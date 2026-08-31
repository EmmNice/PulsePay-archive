/**
 * Card fees and the non-payment lifecycle — SINGLE SOURCE OF TRUTH.
 *
 * ## What was wrong
 *
 * ISSUANCE FEE DID NOT EXIST. The spec prices a card at $3 USD / ₦2,000 NGN and
 * nothing anywhere charged it. Every card ever issued was free.
 *
 * MAINTENANCE FEE WAS DOUBLE THE SPEC. The cron charged `FX_RATE_NGN_PER_USD`,
 * i.e. exactly $1, while the spec says $0.50.
 *
 * THE FX RATE WAS A SIXTH, STALE COPY. The cron hardcoded 1600 NGN/USD. Card
 * *funding* reads `fx_base_rate` from `card_settings` (default 1650), which an
 * operator can actually update. So fees were charged at a rate nobody could
 * change and which already disagreed with the funding rate. The rate now has
 * exactly one reader, `./fx`, which this module delegates to.
 *
 * NGN CARDS WERE CHARGED A USD MAINTENANCE FEE. The cron selected every active
 * card with no currency filter, so ₦-denominated cards were billed a fee that is
 * defined in dollars and, per spec, does not apply to them at all.
 *
 * ## The non-payment schedule
 *
 * The old escalation advanced ONE step per cron run: nsfDay 0→1→3→7→14→30. Since
 * the cron runs daily, reaching "day 30" took five real days — and the emails
 * said "4 days", "tomorrow" and "30 days", none of which were true. Worse, the
 * step that froze the card also made it stop matching the cron's
 * `status = 'active'` filter, so the terminate step could never be reached and
 * cards stalled frozen forever.
 *
 * Stages are now a pure function of REAL ELAPSED DAYS since the fee fell due, so
 * the schedule means what the emails say. `nsfDay` is no longer a counter that
 * gets incremented; it records the last stage the customer was told about, so a
 * daily run does not re-send the same warning.
 */

import { getFxConfig } from "./fx.js";

// ── Pricing ─────────────────────────────────────────────────────────────────

/**
 * One-off fee to issue a USD card, in USD.
 *
 * $3.00, confirmed as the customer-facing price (2026-08-31). This is PulsePay's
 * price to the customer, NOT the provider's cost to PulsePay — Swerv charges its own
 * issuance fee, and the margin between them is a business matter that does not belong
 * in this file.
 */
export const CARD_ISSUANCE_FEE_USD = 3;
/** One-off fee to issue an NGN card, in NGN. Priced directly, not converted. */
export const CARD_ISSUANCE_FEE_NGN = 2_000;
/**
 * Recurring fee per 30-day cycle for a USD card, in USD.
 *
 * $1.50 per active card, confirmed 2026-08-31. Was $0.50. Charged in naira at the
 * configured FX rate — see `maintenanceFeeNgn` — so a rate change moves the naira
 * figure without this constant changing.
 *
 * "Active" here follows `MAINTENANCE_ELIGIBLE_STATUSES` below: a frozen card still
 * attracts the fee, because the issuer is still holding it open, while a terminated
 * one does not.
 */
export const CARD_MAINTENANCE_FEE_USD = 1.5;

/** Length of a billing cycle, and of the initial free period. */
export const MAINTENANCE_CYCLE_DAYS = 30;

// ── Non-payment schedule, in real days after the fee fell due ───────────────

/** Card is frozen and the customer gets a final warning this many days overdue. */
export const NSF_FINAL_WARNING_DAY = 7;
/** Card is permanently terminated this many days overdue. */
export const NSF_TERMINATION_DAY = 10;
/** Gap between the final warning and termination. Must stay >= 3 days. */
export const NSF_WARNING_LEAD_DAYS = NSF_TERMINATION_DAY - NSF_FINAL_WARNING_DAY;

export type NsfStage = "notice" | "reminder" | "final_warning" | "terminate";

/**
 * Ordered stages. `day` is days overdue at which the stage becomes due.
 * Read in reverse so the most advanced applicable stage wins — a card that was
 * missed for several runs jumps straight to where it should be rather than
 * crawling one stage per run.
 */
export const NSF_SCHEDULE: ReadonlyArray<{ day: number; stage: NsfStage }> = [
  { day: 0, stage: "notice" },
  { day: 3, stage: "reminder" },
  { day: NSF_FINAL_WARNING_DAY, stage: "final_warning" },
  { day: NSF_TERMINATION_DAY, stage: "terminate" },
] as const;

/** The stage a card is at, given how many real days its fee is overdue. */
export function nsfStageFor(daysOverdue: number): NsfStage | null {
  if (!Number.isFinite(daysOverdue) || daysOverdue < 0) return null;
  for (let i = NSF_SCHEDULE.length - 1; i >= 0; i--) {
    if (daysOverdue >= NSF_SCHEDULE[i].day) return NSF_SCHEDULE[i].stage;
  }
  return null;
}

/** Stage encoded into `virtual_cards.nsf_day`, so a stage is only announced once. */
export function nsfDayForStage(stage: NsfStage): number {
  const found = NSF_SCHEDULE.find((s) => s.stage === stage);
  return found ? Math.max(1, found.day) : 0;
}

/** Days remaining before termination, for warning copy. Never negative. */
export function daysUntilTermination(daysOverdue: number): number {
  return Math.max(0, NSF_TERMINATION_DAY - daysOverdue);
}

// ── Billing cycle arithmetic ────────────────────────────────────────────────

export interface CycleInfo {
  /** 0 while the card is still inside its free first 30 days. */
  cycle: number;
  /** When the current cycle's fee fell due. */
  dueAt: Date;
  /** Whole days since the fee fell due. */
  daysOverdue: number;
  /** False while the card is still in the free period. */
  isBillable: boolean;
}

/**
 * Which billing cycle a card is in, anchored to its creation date.
 *
 * Anchoring to `createdAt` (rather than to the last charge) means a card billed
 * late does not have its future cycles pushed back, so a customer cannot delay
 * billing indefinitely by paying late.
 */
export function cycleInfo(createdAt: Date, now: Date = new Date()): CycleInfo {
  const DAY = 24 * 60 * 60 * 1000;
  const daysSinceCreation = Math.floor((now.getTime() - createdAt.getTime()) / DAY);
  const cycle = Math.floor(daysSinceCreation / MAINTENANCE_CYCLE_DAYS);
  const dueAt = new Date(createdAt.getTime() + cycle * MAINTENANCE_CYCLE_DAYS * DAY);
  return {
    cycle,
    dueAt,
    daysOverdue: Math.max(0, Math.floor((now.getTime() - dueAt.getTime()) / DAY)),
    isBillable: cycle >= 1,
  };
}

/** Has this cycle's fee already been charged? */
export function isCycleAlreadyCharged(
  lastMaintenanceDate: Date | null | undefined,
  dueAt: Date,
): boolean {
  return !!lastMaintenanceDate && new Date(lastMaintenanceDate) >= dueAt;
}

// ── FX ──────────────────────────────────────────────────────────────────────

/**
 * Re-exported for compatibility. The constant now lives in ./fx, which is the
 * single reader of the operator's rate.
 */
export { FALLBACK_NGN_PER_USD } from "./fx.js";

type Executor = { select: (...args: any[]) => any };

/**
 * NGN per USD, from the same operator-controlled setting card funding uses.
 *
 * Only `fx_base_rate` is applied. The `fx_markup_rate` used when funding is our
 * spread on a customer's conversion; charging it on our own fee would be
 * marking up our own price.
 *
 * This used to read `card_settings` itself, which made it the second of four
 * independent readers of the rate. It now delegates to ./fx so that a change to
 * the fallback chain, the parsing rules, or the settings keys cannot make fees
 * and funding disagree about what the rate is.
 */
export async function ngnPerUsd(exec: Executor): Promise<number> {
  return (await getFxConfig(exec)).baseRate;
}

/** Round a naira amount to kobo. */
export function toNgn(amount: number): number {
  return parseFloat(amount.toFixed(2));
}

/** The recurring maintenance fee in NGN, at the current operator rate. */
export async function maintenanceFeeNgn(exec: Executor): Promise<number> {
  return toNgn(CARD_MAINTENANCE_FEE_USD * (await ngnPerUsd(exec)));
}

/**
 * The one-off issuance fee in NGN for the given card currency.
 *
 * An NGN card is priced directly in naira rather than converted from a dollar
 * figure, so its price does not move when the FX rate does.
 */
export async function issuanceFeeNgn(exec: Executor, currency: "USD" | "NGN"): Promise<number> {
  if (currency === "NGN") return CARD_ISSUANCE_FEE_NGN;
  return toNgn(CARD_ISSUANCE_FEE_USD * (await ngnPerUsd(exec)));
}

/** Only USD cards carry a recurring maintenance fee. */
export function attractsMaintenanceFee(currency: string | null | undefined): boolean {
  return (currency ?? "USD").toUpperCase() === "USD";
}

/** Statuses the maintenance cron must consider. */
export const MAINTENANCE_ELIGIBLE_STATUSES = ["active", "frozen"] as const;

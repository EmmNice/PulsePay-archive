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

import { sql } from "drizzle-orm";
import { cardSettings } from "@workspace/db";
import { getFxConfig } from "./fx.js";

// ── Pricing ─────────────────────────────────────────────────────────────────

/*
 * ── Prices are OPERATOR-SET, not compiled in ─────────────────────────────────
 *
 * The three constants below are DEFAULTS, used when the operator has not set a price or
 * when the settings table cannot be read. The live figure comes from `card_settings`
 * through `cardPricing()`, so changing a card from $3 to $2 is an admin edit rather than
 * a deploy.
 *
 * Every reader must go through `cardPricing()`. Importing the constants and pricing off
 * them is the bug this replaces: the pricing endpoint, the creation charge, the
 * maintenance cron and the ledger note each read the constant directly, so an operator
 * who changed the price would have found the customer charged one figure and told
 * another — the two disagreeing in whichever places were missed.
 */

/**
 * Default one-off fee to issue a USD card, in USD.
 *
 * PulsePay's price to the customer, NOT the provider's cost to PulsePay — the issuer
 * charges its own issuance fee and the margin between them is a business matter that does
 * not belong in this file.
 */
export const DEFAULT_CARD_ISSUANCE_FEE_USD = 3;
/** Default one-off fee to issue an NGN card, in NGN. Priced directly, not converted. */
export const DEFAULT_CARD_ISSUANCE_FEE_NGN = 2_000;
/**
 * Default recurring fee per 30-day cycle for a USD card, in USD.
 *
 * Charged in naira at the configured FX rate — see `maintenanceFeeNgn` — so a rate change
 * moves the naira figure without the price changing.
 *
 * "Active" follows `MAINTENANCE_ELIGIBLE_STATUSES` below: a frozen card still attracts the
 * fee, because the issuer is still holding it open, while a terminated one does not.
 *
 * ## $2.00 as of 2026-09-01, and why changing this line is not enough on its own
 *
 * Previously $1.50, and $0.50 before that. Raising the number here changes the SEED for a fresh
 * deployment and the fallback when the settings row cannot be read — it does NOT change the live
 * charge on any environment that has already run `migrate_swerv.ts`, because that seed inserts
 * with `ON CONFLICT (key) DO NOTHING` and `cardPricing()` prefers the stored row.
 *
 * So the price move needs both halves, and `migrate_swerv.ts` carries the other one: a targeted
 * forward-move of the stored value that leaves a deliberately different operator price alone. See
 * `MAINTENANCE_FEE_SUPERSEDED_VALUES` below.
 */
export const DEFAULT_CARD_MAINTENANCE_FEE_USD = 2;

/**
 * Stored values that are previous DEFAULTS rather than operator decisions.
 *
 * The problem this solves: `card_settings.card_maintenance_fee_usd` holds `'1.5'` on every
 * existing deployment, and there is no column recording whether a human chose that or whether it
 * is simply the seed nobody ever touched. A blanket `UPDATE … SET value = '2'` would silently
 * overwrite an operator who had deliberately priced their cards differently; doing nothing would
 * leave the announced price change unapplied everywhere it matters.
 *
 * Matching on the exact previous defaults is the narrow reading: a row still holding a figure
 * this code once shipped as its default is one nobody has decided about, so moving it forward is
 * the intent. Any other value — `'1.75'`, `'0'`, `'2.5'` — is a choice, and is left untouched.
 *
 * Both spellings of $1.50 are listed because the seed writes `String(1.5)` → `'1.5'` while a
 * human editing the admin field would type `1.50`.
 */
export const MAINTENANCE_FEE_SUPERSEDED_VALUES: readonly string[] = ["0.5", "0.50", "1.5", "1.50"];

/**
 * A ceiling on each configurable price.
 *
 * Not a business rule — a guard against a slipped decimal. `30` typed where `3` was meant
 * would otherwise be accepted, because it is numerically valid. Same reasoning as the
 * failed-transaction fee's bound.
 */
export const MAX_CARD_ISSUANCE_FEE_USD = 50;
export const MAX_CARD_ISSUANCE_FEE_NGN = 100_000;
export const MAX_CARD_MAINTENANCE_FEE_USD = 20;

/**
 * Length of a billing cycle, in days.
 *
 * The clock starts the day the card is issued. There is NO free period: the first cycle
 * begins at issuance and its fee falls due when that cycle ends. An earlier version of
 * this file described 30 days as "free" and the clients advertised it that way, which
 * described a product PulsePay does not sell.
 */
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
  /**
   * How many complete 30-day cycles the card has lived through.
   *
   * 0 during the FIRST cycle — which is not a free period. Billing starts the day the
   * card is issued; a fee simply falls due at the END of each cycle, the way a monthly
   * charge does. Cycle 0 means "the first month is still running", not "this month is
   * free", and describing it as free is what put a claim on the create-card screen that
   * PulsePay does not offer.
   */
  cycle: number;
  /** When the current cycle's fee fell due. */
  dueAt: Date;
  /** Whole days since the fee fell due. */
  daysOverdue: number;
  /** True once at least one full cycle has elapsed and a fee is therefore owed. */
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

/** Settings keys the operator sets card prices with. */
export const CARD_PRICING_SETTING_KEYS = [
  "card_issuance_fee_usd",
  "card_issuance_fee_ngn",
  "card_maintenance_fee_usd",
] as const;

export interface CardPricing {
  /** One-off USD card issuance fee, in USD. */
  issuanceUsd: number;
  /** One-off NGN card issuance fee, in NGN. Priced directly, never converted. */
  issuanceNgn: number;
  /** Recurring USD card fee per cycle, in USD. */
  maintenanceUsd: number;
  /** Where each figure came from. Diagnostic — never a default presented as a price. */
  source: {
    issuanceUsd: "operator" | "default";
    issuanceNgn: "operator" | "default";
    maintenanceUsd: "operator" | "default";
  };
}

/**
 * The operator's card prices. Never throws.
 *
 * One query for all three keys, and the SINGLE place any card price is read. A price the
 * customer is shown and the price they are charged must come from the same call, or an
 * admin edit moves one and not the other.
 *
 * A missing or unparseable setting falls back to the compiled default rather than
 * refusing: a card price that cannot be read must not take card creation down, and
 * `source` says which figures are defaults so an operator can tell.
 */
export async function cardPricing(exec: Executor): Promise<CardPricing> {
  let rows: Array<{ key: string; value: string }> = [];
  try {
    rows = await exec
      .select({ key: cardSettings.key, value: cardSettings.value })
      .from(cardSettings)
      .where(
        sql`${cardSettings.key} IN (${sql.join(
          CARD_PRICING_SETTING_KEYS.map((k) => sql`${k}`),
          sql`, `,
        )})`,
      );
  } catch {
    rows = [];
  }

  const read = (key: string, max: number): number | null => {
    const raw = rows.find((r) => r.key === key)?.value?.trim();
    if (!raw) return null;
    const n = Number(raw);
    // Zero is legal — it is how an operator makes a card free — but a negative price or
    // one past the slipped-decimal ceiling is not.
    if (!Number.isFinite(n) || n < 0 || n > max) return null;
    return n;
  };

  const issuanceUsd = read("card_issuance_fee_usd", MAX_CARD_ISSUANCE_FEE_USD);
  const issuanceNgn = read("card_issuance_fee_ngn", MAX_CARD_ISSUANCE_FEE_NGN);
  const maintenanceUsd = read("card_maintenance_fee_usd", MAX_CARD_MAINTENANCE_FEE_USD);

  return {
    issuanceUsd: issuanceUsd ?? DEFAULT_CARD_ISSUANCE_FEE_USD,
    issuanceNgn: issuanceNgn ?? DEFAULT_CARD_ISSUANCE_FEE_NGN,
    maintenanceUsd: maintenanceUsd ?? DEFAULT_CARD_MAINTENANCE_FEE_USD,
    source: {
      issuanceUsd: issuanceUsd !== null ? "operator" : "default",
      issuanceNgn: issuanceNgn !== null ? "operator" : "default",
      maintenanceUsd: maintenanceUsd !== null ? "operator" : "default",
    },
  };
}

/** Format a USD price the way the customer sees it. `$3` and `$1.50`, never `$3.00`. */
export function formatUsdPrice(amount: number): string {
  return Number.isInteger(amount) ? `$${amount}` : `$${amount.toFixed(2)}`;
}

/** Validate a card price for the admin route. Returns null for a key it does not own. */
export function validateCardPricingSetting(
  key: string,
  value: string,
): { ok: boolean; error?: string } | null {
  const bounds: Record<string, { max: number; label: string; unit: string }> = {
    card_issuance_fee_usd: { max: MAX_CARD_ISSUANCE_FEE_USD, label: "USD card issuance fee", unit: "$" },
    card_issuance_fee_ngn: { max: MAX_CARD_ISSUANCE_FEE_NGN, label: "NGN card issuance fee", unit: "₦" },
    card_maintenance_fee_usd: { max: MAX_CARD_MAINTENANCE_FEE_USD, label: "card maintenance fee", unit: "$" },
  };
  const bound = bounds[key];
  if (!bound) return null;

  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) {
    return { ok: false, error: `The ${bound.label} must be a number of 0 or more (0 makes it free).` };
  }
  if (n > bound.max) {
    return {
      ok: false,
      error: `The ${bound.label} cannot exceed ${bound.unit}${bound.max.toLocaleString("en-NG")}. Did you mean ${bound.unit}${(n / 10).toLocaleString("en-NG")}?`,
    };
  }
  return { ok: true };
}

/** Seed rows, so the admin panel has something to edit. */
export const CARD_PRICING_SETTING_SEEDS: ReadonlyArray<{
  key: string;
  value: string;
  description: string;
}> = [
  {
    key: "card_issuance_fee_usd",
    value: String(DEFAULT_CARD_ISSUANCE_FEE_USD),
    description: "One-off fee (USD) charged to the customer to issue a USD virtual card.",
  },
  {
    key: "card_issuance_fee_ngn",
    value: String(DEFAULT_CARD_ISSUANCE_FEE_NGN),
    description: "One-off fee (NGN) charged to the customer to issue an NGN virtual card.",
  },
  {
    key: "card_maintenance_fee_usd",
    value: String(DEFAULT_CARD_MAINTENANCE_FEE_USD),
    description: "Recurring fee (USD) per 30-day cycle for an active USD virtual card.",
  },
];

/** The recurring maintenance fee in NGN, at the operator's price and rate. */
export async function maintenanceFeeNgn(exec: Executor): Promise<number> {
  const [pricing, rate] = await Promise.all([cardPricing(exec), ngnPerUsd(exec)]);
  return toNgn(pricing.maintenanceUsd * rate);
}

/**
 * The one-off issuance fee in NGN for the given card currency.
 *
 * An NGN card is priced directly in naira rather than converted from a dollar
 * figure, so its price does not move when the FX rate does.
 */
export async function issuanceFeeNgn(exec: Executor, currency: "USD" | "NGN"): Promise<number> {
  const pricing = await cardPricing(exec);
  if (currency === "NGN") return toNgn(pricing.issuanceNgn);
  return toNgn(pricing.issuanceUsd * (await ngnPerUsd(exec)));
}

/** Only USD cards carry a recurring maintenance fee. */
export function attractsMaintenanceFee(currency: string | null | undefined): boolean {
  return (currency ?? "USD").toUpperCase() === "USD";
}

/** Statuses the maintenance cron must consider. */
export const MAINTENANCE_ELIGIBLE_STATUSES = ["active", "frozen"] as const;

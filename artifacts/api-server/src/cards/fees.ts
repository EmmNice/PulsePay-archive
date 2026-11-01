/**
 * Card fees and the non-payment lifecycle. The single source of truth for both.
 *
 * Prices are operator-set in `card_settings` and the FX rate is read only through `./fx`,
 * so fees and card funding use the same rate. Only USD cards carry a maintenance fee.
 *
 * Non-payment stages are a pure function of real days elapsed since the fee fell due.
 * `nsfDay` records the last stage the customer was told about, so a daily run does not
 * repeat a warning.
 */

import { sql } from "drizzle-orm";
import { cardSettings } from "@workspace/db";
import { assertQuotable, getFxConfig } from "./fx.js";

/*
 * The constants below are defaults, used when the operator has not set a price or the
 * settings table cannot be read. Every reader must go through `cardPricing()`, so the price
 * shown and the price charged always agree.
 */

/**
 * Default one-off fee to issue a USD card, in USD.
 *
 * This is PulsePay's price to the customer, not the issuer's cost to PulsePay.
 */
export const DEFAULT_CARD_ISSUANCE_FEE_USD = 3;
/**
 * Default one-off fee to issue an NGN card, in NGN. Priced directly, not converted.
 *
 * ₦2,500 against Swerv's Verve card. Changing this line does not move the price on a deployed
 * environment, because `migrate_swerv.ts` seeds with `ON CONFLICT (key) DO NOTHING`; see
 * `ISSUANCE_FEE_NGN_SUPERSEDED_VALUES`.
 */
export const DEFAULT_CARD_ISSUANCE_FEE_NGN = 2_500;
/**
 * Default recurring fee per 30-day cycle for a USD card, in USD.
 *
 * Charged in naira at the configured FX rate (see `maintenanceFeeNgn`). Frozen cards still
 * attract it; terminated ones do not (see `MAINTENANCE_ELIGIBLE_STATUSES`).
 *
 * Changing this line only changes the seed and the fallback. Existing deployments keep the
 * stored row unless it matches `MAINTENANCE_FEE_SUPERSEDED_VALUES`, which `migrate_swerv.ts` moves forward.
 */
export const DEFAULT_CARD_MAINTENANCE_FEE_USD = 2;

/**
 * Stored values that are previous defaults rather than operator decisions.
 *
 * `migrate_swerv.ts` moves a row holding one of these to the current default and leaves any
 * other value alone as an operator's price. Both spellings are listed because the seed writes
 * `'1.5'` while an admin might type `1.50`.
 */
export const MAINTENANCE_FEE_SUPERSEDED_VALUES: readonly string[] = ["0.5", "0.50", "1.5", "1.50"];

/**
 * Previous NGN issuance defaults, moved forward to ₦2,500 in the same way as
 * `MAINTENANCE_FEE_SUPERSEDED_VALUES`. Any other stored value is left alone.
 */
export const ISSUANCE_FEE_NGN_SUPERSEDED_VALUES: readonly string[] = ["2000", "2000.00", "2000.0"];

/** A ceiling on each configurable price, to catch a slipped decimal (`30` for `3`). */
export const MAX_CARD_ISSUANCE_FEE_USD = 50;
export const MAX_CARD_ISSUANCE_FEE_NGN = 100_000;
export const MAX_CARD_MAINTENANCE_FEE_USD = 20;

/**
 * Length of a billing cycle, in days.
 *
 * The first cycle starts at issuance and its fee falls due when it ends. There is no free period.
 */
export const MAINTENANCE_CYCLE_DAYS = 30;

/** Card is frozen and the customer gets a final warning this many days overdue. */
export const NSF_FINAL_WARNING_DAY = 7;
/** Card is permanently terminated this many days overdue. */
export const NSF_TERMINATION_DAY = 10;
/** Gap between the final warning and termination. Must stay >= 3 days. */
export const NSF_WARNING_LEAD_DAYS = NSF_TERMINATION_DAY - NSF_FINAL_WARNING_DAY;

export type NsfStage = "notice" | "reminder" | "final_warning" | "terminate";

/**
 * Ordered stages. `day` is days overdue at which the stage becomes due.
 * Read in reverse so a card missed for several runs jumps to the most advanced due stage.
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

export interface CycleInfo {
  /**
   * How many complete 30-day cycles the card has lived through.
   *
   * 0 means the first cycle is still running, not that it is free.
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
 * Anchoring to `createdAt` rather than the last charge means paying late does not push
 * later cycles back.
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

/**
 * Re-exported from ./fx, the single reader of the operator's rate. There is no fallback
 * rate: `ngnPerUsd` throws `FxNotConfiguredError` when none is configured.
 */
export { FxNotConfiguredError, assertQuotable } from "./fx.js";

type Executor = { select: (...args: any[]) => any };

/**
 * NGN per USD, from the same operator-controlled setting card funding uses.
 *
 * Only `fx_base_rate` is applied. `fx_markup_rate` is our spread on customer conversions
 * and is not charged on our own fees.
 */
export async function ngnPerUsd(exec: Executor): Promise<number> {
  /*
   * Throws rather than falling back, because an invented rate would silently misprice a fee.
   * `assertQuotable` is the same gate the customer-facing quotes use.
   */
  const config = await getFxConfig(exec);
  assertQuotable(config);
  return config.baseRate;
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
  /** Where each figure came from, for diagnostics. */
  source: {
    issuanceUsd: "operator" | "default";
    issuanceNgn: "operator" | "default";
    maintenanceUsd: "operator" | "default";
  };
}

/**
 * The operator's card prices. Never throws.
 *
 * The single place any card price is read, so the shown and charged prices agree. A missing
 * or invalid setting falls back to the default so card creation keeps working; `source`
 * records which figures are defaults.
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
    // Zero is allowed (a free card); negative or above the ceiling is not.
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
 * An NGN card is priced directly in naira, so its price does not move with the FX rate.
 */
export async function issuanceFeeNgn(exec: Executor, currency: "USD" | "NGN"): Promise<number> {
  const pricing = await cardPricing(exec);
  if (currency === "NGN") return toNgn(pricing.issuanceNgn);
  return toNgn(pricing.issuanceUsd * (await ngnPerUsd(exec)));
}

/**
 * How long an issuance quote is presented as good for.
 *
 * A refresh hint, not a rate lock; there is no quote store. The price check on card creation
 * is the real guarantee (see `issuanceQuote`).
 */
export const ISSUANCE_QUOTE_TTL_SECONDS = 90;

/**
 * What creating a card will cost, broken down.
 *
 * `amountUsd`, `baseRate` and `rateSource` are null for an NGN card, which is priced directly
 * in naira with no conversion.
 */
export interface IssuanceQuote {
  currency: "USD" | "NGN";
  /** What will actually be debited from the naira wallet. The authoritative figure. */
  amountNgn: number;
  /** The price as the customer is quoted it, e.g. `$3` or `₦2,000`. */
  priced: string;
  /** The USD price, for a USD card. Null for NGN. */
  amountUsd: number | null;
  /**
   * The rate `amountNgn` was computed at. Null for NGN.
   *
   * The base rate with no markup, matching `issuanceFeeNgn`, so a client computing naira
   * from it agrees with the debit.
   */
  baseRate: number | null;
  /** Whether that rate came from the operator, the environment, or the compiled fallback. */
  rateSource: "operator" | "env" | "unconfigured" | null;
  quotedAt: string;
  expiresAt: string;
  expiresInSeconds: number;
}

/**
 * Quote the cost of issuing a card, with an advisory expiry.
 *
 * The create request sends back the naira figure the client displayed, and the server refuses
 * if its own figure differs (like the funding route's `409 FX_RATE_CHANGED`). `expiresAt` only
 * tells the client when to re-fetch. Reads through `cardPricing` and `getFxConfig`, so an admin
 * edit moves the quote, the debit and the ledger note together.
 */
export async function issuanceQuote(
  exec: Executor,
  currency: "USD" | "NGN",
  now: Date = new Date(),
): Promise<IssuanceQuote> {
  const pricing = await cardPricing(exec);
  const quotedAt = new Date(now.getTime());
  const expiresAt = new Date(now.getTime() + ISSUANCE_QUOTE_TTL_SECONDS * 1000);

  const common = {
    currency,
    quotedAt: quotedAt.toISOString(),
    expiresAt: expiresAt.toISOString(),
    expiresInSeconds: ISSUANCE_QUOTE_TTL_SECONDS,
  };

  if (currency === "NGN") {
    return {
      ...common,
      currency: "NGN",
      amountNgn: toNgn(pricing.issuanceNgn),
      priced: `₦${pricing.issuanceNgn.toLocaleString("en-NG")}`,
      amountUsd: null,
      baseRate: null,
      rateSource: null,
    };
  }

  const fx = await getFxConfig(exec);
  // Without this guard an unconfigured rate produces a quote of ₦NaN.
  assertQuotable(fx);
  return {
    ...common,
    currency: "USD",
    /*
     * Same inputs as `issuanceFeeNgn`, but computed from the single read above so the naira
     * figure and the displayed rate cannot come from different reads.
     */
    amountNgn: toNgn(pricing.issuanceUsd * fx.baseRate),
    priced: formatUsdPrice(pricing.issuanceUsd),
    amountUsd: pricing.issuanceUsd,
    baseRate: fx.baseRate,
    rateSource: fx.source,
  };
}

/**
 * Whether a naira figure the client displayed still matches what will be charged.
 *
 * Allows one kobo of tolerance for float round-tripping through JSON. Returns false only
 * for a real disagreement.
 */
export function issuancePriceAgrees(displayedNgn: number, actualNgn: number): boolean {
  /*
   * Redundant with the comparison below, which already rejects NaN and Infinity, but kept so
   * a mangled value fails closed even if the comparison is rewritten.
   */
  if (!Number.isFinite(displayedNgn)) return false;
  return Math.abs(displayedNgn - actualNgn) < 0.01;
}

/** Only USD cards carry a recurring maintenance fee. */
export function attractsMaintenanceFee(currency: string | null | undefined): boolean {
  return (currency ?? "USD").toUpperCase() === "USD";
}

/** Statuses the maintenance cron must consider. */
export const MAINTENANCE_ELIGIBLE_STATUSES = ["active", "frozen"] as const;

/**
 * NGN to USD foreign exchange for card funding.
 *
 * The single authority on the rate. Every card conversion between naira and dollars goes
 * through here so an operator rate change applies everywhere, including reversals.
 */
import { sql } from "drizzle-orm";
import { validateFailureSetting } from "./failurePolicy.js";
import { validateCardPricingSetting } from "./fees.js";
import { cardSettings } from "@workspace/db";

/*
 * There are no fallback rates. An unconfigured or unreadable base rate makes FX inactive and
 * `assertQuotable` refuses to quote, because a substituted rate silently misprices real customers.
 */

/** Thrown when a quote is attempted without a usable operator rate. */
export class FxNotConfiguredError extends Error {
  readonly code = "FX_NOT_CONFIGURED";
  constructor(readonly reason: string) {
    super(`Cannot quote a card conversion: ${reason}`);
    this.name = "FxNotConfiguredError";
  }
}

/**
 * Refuse to produce a quote from a configuration that is not usable.
 *
 * Called inside both quote functions so no caller (funding, withdrawal, quote endpoint,
 * reversal) can forget it.
 */
export function assertQuotable(config: FxConfig): void {
  if (config.configError !== null) throw new FxNotConfiguredError(config.configError);
  if (!Number.isFinite(config.baseRate) || config.baseRate <= 0) {
    throw new FxNotConfiguredError(`base rate is not a usable number (${config.baseRate})`);
  }
  if (!Number.isFinite(config.markupRate) || config.markupRate < 0) {
    throw new FxNotConfiguredError(`markup rate is not a usable number (${config.markupRate})`);
  }
}

/**
 * Settings keys this module owns. The admin route whitelists against this list; see
 * `validateFxSetting`.
 */
export const FX_SETTING_KEYS = [
  /*
   * Card prices. Operator-set so a price change is an admin edit, and kept in the FX whitelist
   * so they share the super-admin gate, audit log and validation.
   */
  "card_issuance_fee_usd",
  "card_issuance_fee_ngn",
  "card_maintenance_fee_usd",
  /*
   * Card failure/protection settings. Kept in the same `card_settings` table and whitelist for
   * the same reasons. The module is named `fx` but fronts card configuration generally.
   */
  /** Customer-facing fee for a confirmed-billable failed card transaction, in USD. */
  "card_failed_txn_fee_usd",
  /** How many eligible billable failures trigger a protective freeze. */
  "card_failure_freeze_after_declines",
  "card_failure_protection_threshold",
  /** The rolling window those failures are counted over, in hours. */
  "card_failure_protection_window_hours",
  /** Comma-separated failure categories eligible for the counter. */
  "card_failure_protection_categories",
  "fx_base_rate",
  "fx_markup_rate",
  "fx_is_active",
  "fx_min_fund_ngn",
  "fx_max_fund_ngn",
  /*
   * Outbound (withdrawal) rate and spread. Both are optional and default to their inbound
   * counterparts, so a deployment that never sets them behaves as before. Funding buys dollars
   * and withdrawal sells dollars already held, so they can be priced separately.
   */
  "fx_withdrawal_base_rate",
  "fx_withdrawal_markup_rate",
] as const;

export type FxSettingKey = (typeof FX_SETTING_KEYS)[number];

type Executor = { select: (...args: any[]) => any };

export interface FxConfig {
  /** Wholesale NGN per USD, as configured by the operator. */
  baseRate: number;
  /** Spread as a fraction, e.g. 0.015 for 1.5%. */
  markupRate: number;
  /**
   * The rate a customer actually converts at: `baseRate × (1 + markupRate)`.
   *
   * Full precision. The client rounds it for display but must compute previews from the
   * unrounded value, or they disagree with the server on some amounts.
   */
  effectiveRate: number;
  /** False disables USD card funding without unsetting the rate. */
  isActive: boolean;
  /** Optional funding floor in NGN. null = no floor. */
  minFundNgn: number | null;
  /** Optional funding ceiling in NGN. null = no ceiling. */
  maxFundNgn: number | null;
  /**
   * Where the base rate came from. `"unconfigured"` means there is no rate and nothing is charged.
   */
  source: "operator" | "env" | "unconfigured";
  /**
   * Why this configuration cannot be quoted from, or null when it can.
   *
   * Non-null makes `isActive` false and `assertQuotable` throw. The reason lets the admin screen
   * and alert name the missing key.
   */
  configError: string | null;
  updatedAt: Date | null;
  updatedBy: string | null;

  /**
   * Wholesale NGN per USD for the outbound direction, card back to wallet.
   *
   * Equal to `baseRate` unless `fx_withdrawal_base_rate` is set. Never null, so the inheritance
   * rule lives only in `getFxConfig`.
   */
  withdrawalBaseRate: number;
  /** Spread applied to a withdrawal. Equal to `markupRate` unless separately configured. */
  withdrawalMarkupRate: number;
  /**
   * Whether the outbound numbers are the operator's own or inherited from the inbound ones.
   *
   * `"inherited"` only when neither withdrawal key is set; `"operator"` as soon as either is.
   */
  withdrawalRateSource: "operator" | "inherited";
}

export interface FxQuote {
  amountNgn: number;
  /** USD credited to the card, rounded to cents. */
  amountUsd: number;
  baseRate: number;
  markupRate: number;
  effectiveRate: number;
  /**
   * Our margin on this conversion, in naira.
   *
   * `amountNgn - (amountUsd × baseRate)`, using the rounded `amountUsd` that is actually credited,
   * so sub-cent rounding lands in the margin. It is written to `platform_revenue.amount`, which is
   * in naira like the other margin rows.
   */
  fxSpreadNgn: number;
}

function parsePositive(raw: string | undefined | null): number | null {
  if (raw === undefined || raw === null) return null;
  const n = parseFloat(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Read the live FX configuration.
 *
 * Never throws, so card screens can render while conversion is unavailable. An unconfigured or
 * unreadable rate yields `configError`, `isActive: false` and `baseRate` NaN, and `assertQuotable`
 * refuses to convert. NaN rather than 0 because 0 produces plausible-looking figures (0 or
 * Infinity) while NaN fails every comparison.
 */
export async function getFxConfig(exec: Executor): Promise<FxConfig> {
  let rows: Array<{ key: string; value: string; updatedAt: Date | null; updatedBy: string | null }> = [];
  let readFailed: string | null = null;
  try {
    rows = await exec
      .select({
        key: cardSettings.key,
        value: cardSettings.value,
        updatedAt: cardSettings.updatedAt,
        updatedBy: cardSettings.updatedBy,
      })
      .from(cardSettings)
      .where(sql`${cardSettings.key} IN (
        'fx_base_rate', 'fx_markup_rate', 'fx_is_active', 'fx_min_fund_ngn', 'fx_max_fund_ngn',
        'fx_withdrawal_base_rate', 'fx_withdrawal_markup_rate'
      )`);
  } catch (e: any) {
    /* A failed read refuses to quote rather than falling back to a guessed rate. */
    readFailed = `the rate configuration could not be read (${e?.message ?? "unknown error"})`;
    console.error("[CardFX] Could not read FX settings — conversion is DISABLED:", e?.message);
  }

  const get = (k: FxSettingKey) => rows.find((r) => r.key === k);

  const baseRow = get("fx_base_rate");
  const operatorBase = parsePositive(baseRow?.value);
  /* The env override is explicit deployment configuration, not a fallback. */
  const envBase = parsePositive(process.env.NGN_USD_RATE);

  /*
   * A markup of 0 is valid (pass the wholesale rate through); a negative markup is rejected.
   * A missing row is distinguished from an explicit 0.
   */
  const markupRaw = get("fx_markup_rate")?.value;
  const parsedMarkup = markupRaw === undefined ? null : parseFloat(markupRaw);
  const operatorMarkup =
    parsedMarkup !== null && Number.isFinite(parsedMarkup) && parsedMarkup >= 0 ? parsedMarkup : null;

  /*
   * The two keys are treated differently on purpose. Without a base rate there is nothing to
   * convert at, so FX refuses. Without a spread the wholesale conversion is still valid, so the
   * spread resolves to 0: PulsePay forgoes its margin rather than charging a spread nobody set.
   */
  const configError =
    readFailed ??
    (operatorBase === null && envBase === null
      ? "no operator base rate is configured (fx_base_rate is missing or not a positive number)"
      : null);

  const baseRate = configError ? Number.NaN : (operatorBase ?? envBase)!;
  const markupRate = configError ? Number.NaN : (operatorMarkup ?? 0);
  const source: FxConfig["source"] = configError ? "unconfigured" : operatorBase !== null ? "operator" : "env";

  /*
   * Absent `fx_is_active` means active, so existing deployments keep working. A configuration
   * error forces it inactive, so the flag every caller checks also covers "no rate".
   */
  const activeRaw = get("fx_is_active")?.value?.trim().toLowerCase();
  const operatorActive = activeRaw === undefined ? true : activeRaw !== "false" && activeRaw !== "0";
  const isActive = configError === null && operatorActive;

  const updatedRow = baseRow ?? get("fx_markup_rate");

  /*
   * Each outbound key falls back independently to its inbound counterpart, so setting only the
   * withdrawal rate is a complete configuration. Same rules as inbound: a zero rate is invalid,
   * a zero spread is allowed.
   */
  const withdrawalBaseRow = get("fx_withdrawal_base_rate");
  const withdrawalMarkupRow = get("fx_withdrawal_markup_rate");

  const operatorWithdrawalBase = parsePositive(withdrawalBaseRow?.value);
  const rawWithdrawalMarkup = parseFloat(withdrawalMarkupRow?.value ?? "");
  const operatorWithdrawalMarkup =
    Number.isFinite(rawWithdrawalMarkup) && rawWithdrawalMarkup >= 0 ? rawWithdrawalMarkup : null;

  return {
    baseRate,
    markupRate,
    effectiveRate: baseRate * (1 + markupRate),
    isActive,
    minFundNgn: parsePositive(get("fx_min_fund_ngn")?.value),
    maxFundNgn: parsePositive(get("fx_max_fund_ngn")?.value),
    source,
    configError,
    updatedAt: updatedRow?.updatedAt ?? null,
    updatedBy: updatedRow?.updatedBy ?? null,
    /*
     * An unconfigured funding rate leaves the withdrawal rate NaN too, and `assertQuotable` catches
     * it in `quoteUsdToNgn`. Do not substitute a number here.
     */
    withdrawalBaseRate: operatorWithdrawalBase ?? baseRate,
    withdrawalMarkupRate: operatorWithdrawalMarkup ?? markupRate,
    withdrawalRateSource:
      operatorWithdrawalBase !== null || operatorWithdrawalMarkup !== null ? "operator" : "inherited",
  };
}

/**
 * Convert naira to dollars at the configured rate.
 *
 * Pure and synchronous so the funding route, quote endpoint and tests compute identical figures.
 * Routes must not do this arithmetic themselves.
 */
export function quoteNgnToUsd(config: FxConfig, amountNgn: number): FxQuote {
  assertQuotable(config);
  const amountUsd = parseFloat((amountNgn / config.effectiveRate).toFixed(2));
  const wholesaleNgn = amountUsd * config.baseRate;
  return {
    amountNgn: parseFloat(amountNgn.toFixed(2)),
    amountUsd,
    baseRate: config.baseRate,
    markupRate: config.markupRate,
    effectiveRate: config.effectiveRate,
    fxSpreadNgn: parseFloat((amountNgn - wholesaleNgn).toFixed(2)),
  };
}

/**
 * The "quote" for funding a naira card from a naira wallet: one to one, no conversion.
 *
 * Lets naira and dollar cards share one funding path. `amountUsd` holds the amount in the card's
 * currency, so naira here despite the name. `fxSpreadNgn` is 0 because no currency is crossed;
 * `nonCrossingQuote` in `cards/withdrawal.ts` is the matching return leg.
 */
export function passThroughNgnQuote(amountNgn: number): FxQuote {
  const rounded = parseFloat(amountNgn.toFixed(2));
  return {
    amountNgn: rounded,
    amountUsd: rounded,
    baseRate: 1,
    markupRate: 0,
    effectiveRate: 1,
    fxSpreadNgn: 0,
  };
}

/**
 * Convert dollars back to naira at the funding wholesale rate, with no spread.
 *
 * For reversals, which must undo a conversion at the rate it happened at, and for callers that
 * want the wholesale figure. Customer withdrawals use `quoteUsdToNgn`. It uses the funding rate,
 * not `withdrawalBaseRate`, because it undoes an inbound conversion. `cards/reversal.ts` prefers
 * the rate stored on the original row and falls back to this for older rows.
 */
export function usdToNgnAtBase(config: FxConfig, amountUsd: number): number {
  return parseFloat((amountUsd * config.baseRate).toFixed(2));
}

/** A USD to NGN conversion, with the fee shown separately. */
export interface UsdToNgnQuote {
  amountUsd: number;
  /** Naira the dollars are worth at the configured rate, before the fee. */
  grossNgn: number;
  /** The configured FX conversion fee, in naira. */
  feeNgn: number;
  /** What the customer actually receives: `grossNgn - feeNgn`. */
  amountNgn: number;
  baseRate: number;
  markupRate: number;
  /** The rate the customer effectively received: `amountNgn / amountUsd`. */
  effectiveRate: number;
}

/**
 * Convert dollars to naira for a customer withdrawal, applying the configured fee.
 *
 * Uses `withdrawalBaseRate` and `withdrawalMarkupRate`, which default to the inbound pair. The fee
 * is deducted from the gross naira rather than folded into the rate, so it can be shown to the
 * customer and reconciled; this mirrors `fxSpreadNgn` on the inbound side.
 */
export function quoteUsdToNgn(config: FxConfig, amountUsd: number): UsdToNgnQuote {
  /*
   * Same guard as the inbound quote. An invented rate here would underpay the customer.
   */
  assertQuotable(config);
  const grossNgn = parseFloat((amountUsd * config.withdrawalBaseRate).toFixed(2));
  const feeNgn = parseFloat((grossNgn * config.withdrawalMarkupRate).toFixed(2));
  // Never return a negative amount: a markup above 100% is a configuration error and means
  // "no proceeds", not "the customer owes us".
  const amountNgn = parseFloat(Math.max(0, grossNgn - feeNgn).toFixed(2));
  return {
    amountUsd: parseFloat(amountUsd.toFixed(2)),
    grossNgn,
    feeNgn,
    amountNgn,
    /*
     * Report the outbound pair, because the withdrawal's `card_transactions` row stores these as
     * `fx_base_rate` / `fx_markup_rate` and a reversal later reads them.
     */
    baseRate: config.withdrawalBaseRate,
    markupRate: config.withdrawalMarkupRate,
    effectiveRate:
      amountUsd > 0 ? parseFloat((amountNgn / amountUsd).toFixed(4)) : config.withdrawalBaseRate,
  };
}

export interface FundingLimitCheck {
  ok: boolean;
  code?: "FX_DISABLED" | "BELOW_MINIMUM" | "ABOVE_MAXIMUM" | "ZERO_USD";
  message?: string;
}

/**
 * Whether this NGN amount may be converted right now.
 *
 * Separate from `quoteNgnToUsd` (arithmetic) because this is policy, and the preview endpoint
 * needs the arithmetic even when policy refuses, to show the minimum.
 */
export function checkFundingLimits(config: FxConfig, amountNgn: number, amountUsd: number): FundingLimitCheck {
  if (!config.isActive) {
    return {
      ok: false,
      code: "FX_DISABLED",
      message: "USD card funding is temporarily unavailable. Please try again later.",
    };
  }
  if (config.minFundNgn !== null && amountNgn < config.minFundNgn) {
    return {
      ok: false,
      code: "BELOW_MINIMUM",
      message: `Minimum funding amount is ₦${config.minFundNgn.toLocaleString("en-NG")}.`,
    };
  }
  if (config.maxFundNgn !== null && amountNgn > config.maxFundNgn) {
    return {
      ok: false,
      code: "ABOVE_MAXIMUM",
      message: `Maximum funding amount is ₦${config.maxFundNgn.toLocaleString("en-NG")}.`,
    };
  }
  /*
   * An amount too small to buy one cent would debit naira and credit $0.00.
   */
  if (amountUsd <= 0) {
    return {
      ok: false,
      code: "ZERO_USD",
      message: `₦${amountNgn.toLocaleString("en-NG")} converts to less than $0.01 at the current rate.`,
    };
  }
  return { ok: true };
}

/**
 * Validate an operator-supplied FX setting before it is written.
 *
 * A bad value would poison every conversion. Bounds are sanity checks to catch a slipped decimal
 * point (16.50 or 165000 instead of 1650), not pricing policy.
 */
export function validateFxSetting(key: string, value: unknown): { ok: boolean; error?: string } {
  /*
   * Failure/protection settings are validated by their own module, next to the code that reads
   * them. Returns null for keys it does not own.
   */
  if (typeof value === "string") {
    const delegated = validateFailureSetting(key, value.trim());
    if (delegated) return delegated;
    // Card prices, same delegation. Returns null for a key it does not own.
    const priced = validateCardPricingSetting(key, value.trim());
    if (priced) return priced;
  }

  const raw = String(value ?? "").trim();
  if (raw === "") return { ok: false, error: `${key} cannot be empty` };

  switch (key) {
    /*
     * Inbound and outbound rates fall through to the same bounds check.
     */
    case "fx_base_rate":
    case "fx_withdrawal_base_rate": {
      const n = parseFloat(raw);
      if (!Number.isFinite(n)) return { ok: false, error: `${key} must be a number` };
      if (n <= 0) return { ok: false, error: `${key} must be greater than zero` };
      if (n < 100 || n > 100_000) {
        return {
          ok: false,
          error: `${key} of ${n} looks like a slipped decimal point — expected NGN per USD (e.g. 1650). Refusing values outside 100–100,000.`,
        };
      }
      return { ok: true };
    }
    case "fx_markup_rate":
    case "fx_withdrawal_markup_rate": {
      const n = parseFloat(raw);
      if (!Number.isFinite(n)) return { ok: false, error: `${key} must be a number` };
      if (n < 0) return { ok: false, error: `${key} cannot be negative` };
      if (n > 0.5) {
        return {
          ok: false,
          error: `${key} is a FRACTION, not a percentage — ${n} means ${(n * 100).toFixed(0)}%. Use 0.015 for 1.5%. Refusing anything above 0.5.`,
        };
      }
      return { ok: true };
    }
    case "fx_is_active": {
      if (raw !== "true" && raw !== "false") {
        return { ok: false, error: 'fx_is_active must be "true" or "false"' };
      }
      return { ok: true };
    }
    case "fx_min_fund_ngn":
    case "fx_max_fund_ngn": {
      const n = parseFloat(raw);
      if (!Number.isFinite(n) || n <= 0) return { ok: false, error: `${key} must be a positive number` };
      return { ok: true };
    }
    default:
      return { ok: true };
  }
}

export function isFxSettingKey(key: string): key is FxSettingKey {
  return (FX_SETTING_KEYS as readonly string[]).includes(key);
}

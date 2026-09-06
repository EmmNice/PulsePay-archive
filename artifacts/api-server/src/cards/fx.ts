/**
 * NGN → USD foreign exchange for card funding.
 *
 * THE SINGLE AUTHORITY ON THE RATE. Before this module the rate was read in four
 * places with four slightly different fallback chains:
 *
 *   - cards/fees.ts `ngnPerUsd()`      — base rate only, for our own fees
 *   - routes.ts card funding           — base + markup, inline
 *   - routes.ts card withdrawal        — base only, inline
 *   - routes.ts transaction reversal   — `parseFloat(tx.amount) * 1650`, hardcoded
 *
 * The hardcoded one is the reason this exists: an operator who changed the rate
 * in the admin panel changed three of the four, and reversals silently kept
 * using 1650 forever. A rate with four readers is not admin-controlled, it is
 * admin-suggested.
 *
 * Everything that converts between naira and dollars for a card now comes
 * through here.
 */
import { sql } from "drizzle-orm";
import { validateFailureSetting } from "./failurePolicy.js";
import { validateCardPricingSetting } from "./fees.js";
import { cardSettings } from "@workspace/db";

/** Used when there is no operator setting and no env override. */
export const FALLBACK_NGN_PER_USD = 1650;

/** Default spread if the operator has never set one. 1.5%. */
export const FALLBACK_MARKUP_RATE = 0.015;

/**
 * Settings keys this module owns.
 *
 * Exported so the admin route can whitelist against exactly this list rather
 * than accepting any string — see `validateFxSetting`.
 */
export const FX_SETTING_KEYS = [
  /*
   * Card prices. Operator-set so reducing the USD card from $3 to $2 is an admin edit
   * rather than a deploy. They live in the same table and the same whitelist as the FX
   * keys, inheriting the super-admin gate, the audit log and the validation gate without a
   * second mechanism.
   */
  "card_issuance_fee_usd",
  "card_issuance_fee_ngn",
  "card_maintenance_fee_usd",
  /*
   * Card failure/protection settings.
   *
   * They live in the same `card_settings` table and the same whitelist as the FX keys,
   * so they inherit the admin PATCH route, the audit log and the validation gate
   * without a second mechanism. The module is named `fx` for historical reasons; the
   * table it fronts is the operator's card configuration generally.
   */
  /** Customer-facing fee for a CONFIRMED-BILLABLE failed card transaction, in USD. */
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
   * FULL PRECISION, deliberately not rounded. The client rounds this for
   * display but must compute its preview from the unrounded value, or a preview
   * built from a 2dp rate disagrees with the server on some amounts.
   */
  effectiveRate: number;
  /** False disables USD card funding without unsetting the rate. */
  isActive: boolean;
  /** Optional funding floor in NGN. null = no floor. */
  minFundNgn: number | null;
  /** Optional funding ceiling in NGN. null = no ceiling. */
  maxFundNgn: number | null;
  /** Where the base rate came from. Diagnostic — never a guess presented as fact. */
  source: "operator" | "env" | "fallback";
  updatedAt: Date | null;
  updatedBy: string | null;
}

export interface FxQuote {
  amountNgn: number;
  /** USD credited to the card, rounded to cents. */
  amountUsd: number;
  baseRate: number;
  markupRate: number;
  effectiveRate: number;
  /**
   * Our margin on this conversion, IN NAIRA.
   *
   * `amountNgn - (amountUsd × baseRate)`: what the customer paid, less what the
   * dollars we credited cost at the wholesale rate. Derived from the ROUNDED
   * `amountUsd` on purpose, because that is the amount actually credited — the
   * sub-cent rounding difference belongs in the margin, not in a fifth decimal
   * place nobody reconciles.
   *
   * The previous formula was `amountNgn × markup / effectiveRate`, which is a
   * USD figure. It was written to `platform_revenue.amount` alongside
   * transfer_margin and vtu_margin rows, which are all naira, so a ₦5,000
   * conversion earning ₦66.50 was recorded as ₦0.04 — FX income under-reported
   * by roughly the exchange rate itself.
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
 * Never throws. A database that cannot answer falls back through env to a
 * constant, because refusing to quote a rate would take down card funding
 * entirely — but `source` reports which one was used, so "the operator's rate is
 * not being applied" is visible rather than silent.
 */
export async function getFxConfig(exec: Executor): Promise<FxConfig> {
  let rows: Array<{ key: string; value: string; updatedAt: Date | null; updatedBy: string | null }> = [];
  try {
    rows = await exec
      .select({
        key: cardSettings.key,
        value: cardSettings.value,
        updatedAt: cardSettings.updatedAt,
        updatedBy: cardSettings.updatedBy,
      })
      .from(cardSettings)
      .where(sql`${cardSettings.key} IN ('fx_base_rate', 'fx_markup_rate', 'fx_is_active', 'fx_min_fund_ngn', 'fx_max_fund_ngn')`);
  } catch (e: any) {
    console.error("[CardFX] Could not read FX settings, falling back:", e?.message);
  }

  const get = (k: FxSettingKey) => rows.find((r) => r.key === k);

  const baseRow = get("fx_base_rate");
  const operatorBase = parsePositive(baseRow?.value);
  const envBase = parsePositive(process.env.NGN_USD_RATE);

  const baseRate = operatorBase ?? envBase ?? FALLBACK_NGN_PER_USD;
  const source: FxConfig["source"] = operatorBase ? "operator" : envBase ? "env" : "fallback";

  /*
   * A markup of exactly 0 is legitimate — an operator may choose to pass the
   * wholesale rate through — so this cannot use the positive-only parser.
   * A negative markup would mean paying customers to convert, which is a
   * misconfiguration rather than a policy, so it is rejected.
   */
  const rawMarkup = parseFloat(get("fx_markup_rate")?.value ?? "");
  const markupRate = Number.isFinite(rawMarkup) && rawMarkup >= 0 ? rawMarkup : FALLBACK_MARKUP_RATE;

  // Absent means active: an existing deployment that has never set this key must
  // keep working, and card funding was on before the flag existed.
  const activeRaw = get("fx_is_active")?.value?.trim().toLowerCase();
  const isActive = activeRaw === undefined ? true : activeRaw !== "false" && activeRaw !== "0";

  const updatedRow = baseRow ?? get("fx_markup_rate");

  return {
    baseRate,
    markupRate,
    effectiveRate: baseRate * (1 + markupRate),
    isActive,
    minFundNgn: parsePositive(get("fx_min_fund_ngn")?.value),
    maxFundNgn: parsePositive(get("fx_max_fund_ngn")?.value),
    source,
    updatedAt: updatedRow?.updatedAt ?? null,
    updatedBy: updatedRow?.updatedBy ?? null,
  };
}

/**
 * Convert naira to dollars at the configured rate.
 *
 * Pure and synchronous so the funding route, the quote endpoint and the tests
 * all compute the identical figure from the identical input. The route must not
 * do this arithmetic itself; that is how the four readers happened.
 */
export function quoteNgnToUsd(config: FxConfig, amountNgn: number): FxQuote {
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
 * Convert dollars back to naira at the WHOLESALE rate — no spread.
 *
 * Retained for REVERSALS, which must undo a conversion at the rate it originally
 * happened at, and for any caller that genuinely wants the wholesale figure. It is
 * NOT the customer-facing withdrawal calculation — that is `quoteUsdToNgn` below,
 * which applies the configured conversion fee.
 */
export function usdToNgnAtBase(config: FxConfig, amountUsd: number): number {
  return parseFloat((amountUsd * config.baseRate).toFixed(2));
}

/** A USD → NGN conversion, with the fee shown separately. */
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
 * ## Where the numbers come from
 *
 * Both the rate and the fee come from the same admin-configured `card_settings` rows
 * that `getFxConfig` reads and that `quoteNgnToUsd` uses for the inbound direction —
 * `fx_base_rate` and `fx_markup_rate`. There is deliberately no second rate, no
 * withdrawal-specific rate and no customer-supplied rate: the admin panel is the only
 * place a rate is set, in either direction.
 *
 * ## Why the fee is deducted rather than folded into the rate
 *
 * $10 at ₦1,700 is ₦17,000, and the fee is then taken off that. Computing it as
 * `usd × rate ÷ (1 + markup)` would produce a slightly different number and, more
 * importantly, would hide the fee inside the rate — so the customer could not be shown
 * what they were charged, and the naira the fee earned could not be reconciled against
 * the conversion that produced it. `fxSpreadNgn` on the inbound side exists for exactly
 * that reason, and this is its mirror.
 *
 * ## This changes behaviour
 *
 * Withdrawal previously used `usdToNgnAtBase` — the wholesale rate with **no fee at
 * all**. Applying the configured fee on the way out is what the pricing rules ask for,
 * but it does mean a customer withdrawing $10 now receives less naira than before, and
 * that the platform earns FX revenue on withdrawals it previously did not. That is a
 * pricing decision, recorded here so it is visible rather than discovered.
 */
export function quoteUsdToNgn(config: FxConfig, amountUsd: number): UsdToNgnQuote {
  const grossNgn = parseFloat((amountUsd * config.baseRate).toFixed(2));
  const feeNgn = parseFloat((grossNgn * config.markupRate).toFixed(2));
  // Never hand back a negative amount: a markup above 100% would be a configuration
  // error, and the safe reading of it is "no proceeds", not "the customer owes us".
  const amountNgn = parseFloat(Math.max(0, grossNgn - feeNgn).toFixed(2));
  return {
    amountUsd: parseFloat(amountUsd.toFixed(2)),
    grossNgn,
    feeNgn,
    amountNgn,
    baseRate: config.baseRate,
    markupRate: config.markupRate,
    effectiveRate: amountUsd > 0 ? parseFloat((amountNgn / amountUsd).toFixed(4)) : config.baseRate,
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
 * Separate from `quoteNgnToUsd` because a quote is arithmetic and this is
 * policy; the preview endpoint wants the arithmetic even when policy would
 * refuse it, so the customer can be told the minimum rather than shown nothing.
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
   * An amount too small to buy one cent.
   *
   * Without this the customer is debited naira and credited $0.00 — the money
   * leaves the wallet and arrives nowhere, and every figure in the ledger is
   * internally consistent, so nothing looks wrong.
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
 * `PATCH /api/admin/card-settings/:key` previously accepted any key with any
 * value and wrote `String(value)` straight in. `fx_base_rate = "abc"` would then
 * poison every conversion until each reader's `parseFloat` fallback silently
 * rescued it at a rate the operator never chose — the failure being invisible is
 * the whole problem, since the money still moves.
 *
 * Bounds are sanity checks, not policy: they exist to catch a slipped decimal
 * point (16.50 or 165000 instead of 1650), which is the realistic way this
 * setting gets broken.
 */
export function validateFxSetting(key: string, value: unknown): { ok: boolean; error?: string } {
  /*
   * The failure/protection settings validate themselves.
   *
   * Delegated rather than inlined so the rules live next to the code that reads them —
   * a threshold's bounds and its parser drifting apart is how a value the admin panel
   * accepted becomes a value the policy reader silently ignores. Returns null when the
   * key is not one of those, and this function carries on to its own cases below.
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
    case "fx_base_rate": {
      const n = parseFloat(raw);
      if (!Number.isFinite(n)) return { ok: false, error: "fx_base_rate must be a number" };
      if (n <= 0) return { ok: false, error: "fx_base_rate must be greater than zero" };
      if (n < 100 || n > 100_000) {
        return {
          ok: false,
          error: `fx_base_rate of ${n} looks like a slipped decimal point — expected NGN per USD (e.g. 1650). Refusing values outside 100–100,000.`,
        };
      }
      return { ok: true };
    }
    case "fx_markup_rate": {
      const n = parseFloat(raw);
      if (!Number.isFinite(n)) return { ok: false, error: "fx_markup_rate must be a number" };
      if (n < 0) return { ok: false, error: "fx_markup_rate cannot be negative" };
      if (n > 0.5) {
        return {
          ok: false,
          error: `fx_markup_rate is a FRACTION, not a percentage — ${n} means ${(n * 100).toFixed(0)}%. Use 0.015 for 1.5%. Refusing anything above 0.5.`,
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

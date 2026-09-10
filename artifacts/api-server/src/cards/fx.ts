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

/*
 * ── THE FALLBACK RATES ARE GONE ───────────────────────────────────────────────
 *
 * There used to be two constants here:
 *
 *     export const FALLBACK_NGN_PER_USD = 1650;
 *     export const FALLBACK_MARKUP_RATE = 0.015;
 *
 * and `getFxConfig` resolved `operatorBase ?? envBase ?? FALLBACK_NGN_PER_USD`. In production
 * both operator rows are set (`fx_base_rate = 1500`, `fx_markup_rate = 0.015`, audited to
 * `card_settings.updated_by`), so neither constant was ever reached — which is exactly what made
 * them dangerous rather than harmless.
 *
 * The failure they created was silent and it was mispricing. Delete the two rows, or lose the
 * database read to a transient error, and card funding carried on quoting — at ₦1,650/$ against a
 * configured ₦1,500/$, a 10% error in PulsePay's favour, applied to real customers, with nothing
 * on any screen saying the operator's rate was not the rate being charged. `source: "fallback"`
 * was reported, and nothing consumed it.
 *
 * A price nobody chose is not a default, it is a bug with a plausible value. So there is no
 * fallback now: an unconfigured or unreadable rate makes FX INACTIVE, and `assertQuotable` makes
 * quoting impossible rather than merely discouraged. Refusing to convert is recoverable in one
 * admin edit; overcharging a thousand customers by 10% is not.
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
 * Called at the top of BOTH quote functions rather than left to callers. `checkFundingLimits`
 * already refuses on `isActive`, and the funding route already calls it — but a guard that lives
 * only in the caller protects only the callers that remember it, and there are four of them
 * (funding route, withdrawal, the quote endpoint, the reversal path). This is the one place that
 * cannot be forgotten.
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
  /*
   * ── THE OUTBOUND DIRECTION, CONFIGURED SEPARATELY ──────────────────────────
   *
   * Both are OPTIONAL and both default to their inbound counterpart above. That inheritance is
   * the entire compatibility story: a deployment that never sets these behaves exactly as it did
   * when one rate and one spread served both directions, so this change moves nobody's money
   * until an operator decides it should.
   *
   * They exist because funding and withdrawal are not the same trade. Funding buys dollars at
   * whatever the market asks; withdrawal sells dollars PulsePay already holds. Tying them to one
   * spread meant a rate change made to price one direction correctly silently repriced the other
   * in the opposite direction — widening the funding spread to cover a costlier purchase also
   * widened what was deducted from a customer taking their own money out.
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
  /**
   * Where the base rate came from. `"unconfigured"` replaces the old `"fallback"`.
   *
   * The rename is the point: `"fallback"` described a rate that was being charged, and this one
   * describes the absence of a rate. Nothing is charged on it.
   */
  source: "operator" | "env" | "unconfigured";
  /**
   * Why this configuration cannot be quoted from, or null when it can.
   *
   * Non-null makes `isActive` false and makes `assertQuotable` throw. It carries the reason so the
   * admin screen and the alert can say which key is missing instead of "FX unavailable".
   */
  configError: string | null;
  updatedAt: Date | null;
  updatedBy: string | null;

  /**
   * Wholesale NGN per USD for the OUTBOUND direction — card back to wallet.
   *
   * Equal to `baseRate` unless the operator has set `fx_withdrawal_base_rate`. Always a number,
   * never null, so no caller has to implement the inheritance rule a second time: the one place
   * that decides "withdrawal falls back to funding" is `getFxConfig`, and everything downstream
   * just reads a rate. A nullable field here would put that decision in every consumer, which is
   * how `fx.ts` came to exist in the first place — four readers, four fallback chains, one of
   * them a hardcoded 1650.
   */
  withdrawalBaseRate: number;
  /** Spread applied to a withdrawal. Equal to `markupRate` unless separately configured. */
  withdrawalMarkupRate: number;
  /**
   * Whether the outbound numbers are the operator's own or inherited from the inbound ones.
   *
   * Diagnostic, for the same reason `source` is: "the withdrawal rate I set is not being applied"
   * has to be answerable without reading the table. `"inherited"` when NEITHER withdrawal key is
   * set, `"operator"` as soon as either is — a half-configured direction is still a deliberate
   * choice, and reporting it as inherited would hide the half that is live.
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
 * Still never throws — a card screen must be able to render without a rate, so that a customer can
 * see their balance and their transactions while conversion is unavailable. What it will not do is
 * INVENT a rate. An unconfigured or unreadable rate yields `configError`, `isActive: false` and a
 * `baseRate` of `NaN`, and `assertQuotable` turns any attempt to convert into a thrown error.
 *
 * NaN rather than 0 is deliberate. Zero divides to `Infinity` and multiplies to `0` — both of which
 * are numbers that flow onward and land in a ledger looking like data. NaN poisons every
 * expression it touches and fails every comparison, so a missed guard surfaces immediately instead
 * of writing a plausible figure.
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
    /*
     * A failed read is now a REFUSAL, not a fallback.
     *
     * This logged "falling back" and carried on quoting at 1650. A transient database error
     * therefore repriced every conversion by 10% for as long as it lasted, and the only trace was
     * one console line.
     */
    readFailed = `the rate configuration could not be read (${e?.message ?? "unknown error"})`;
    console.error("[CardFX] Could not read FX settings — conversion is DISABLED:", e?.message);
  }

  const get = (k: FxSettingKey) => rows.find((r) => r.key === k);

  const baseRow = get("fx_base_rate");
  const operatorBase = parsePositive(baseRow?.value);
  /*
   * The env override is retained, and it is retained as CONFIGURATION rather than as a fallback:
   * it is an explicit deployment-level value an operator set on purpose. What is gone is the
   * unconfigured third tier below it.
   */
  const envBase = parsePositive(process.env.NGN_USD_RATE);

  /*
   * A markup of exactly 0 is legitimate — an operator may choose to pass the wholesale rate
   * through — so this cannot use the positive-only parser. A negative markup would mean paying
   * customers to convert, which is a misconfiguration rather than a policy, so it is rejected.
   *
   * ABSENT is now distinguished from ZERO. Previously both produced 0.015: a row explicitly set to
   * `0` parsed fine, but a MISSING row also silently became 1.5%. Those are opposite operator
   * intentions and they must not resolve to the same number.
   */
  const markupRaw = get("fx_markup_rate")?.value;
  const parsedMarkup = markupRaw === undefined ? null : parseFloat(markupRaw);
  const operatorMarkup =
    parsedMarkup !== null && Number.isFinite(parsedMarkup) && parsedMarkup >= 0 ? parsedMarkup : null;

  /*
   * ── THE TWO KEYS ARE TREATED DIFFERENTLY, AND THAT IS THE WHOLE DESIGN ──────
   *
   * A first cut of this change required BOTH keys and refused otherwise. That was wrong, and the
   * test suite said so: dozens of cases configure a base rate and nothing else, and under that rule
   * a deployment with a rate but no spread could not convert at all. Turning a missing SPREAD into
   * a funding outage trades one failure for a worse one.
   *
   * The two keys are not symmetrical:
   *
   *   · WITHOUT A BASE RATE there is no conversion to perform. Any number substituted here is a
   *     price nobody chose, and the old constant (₦1,650/$ against a configured ₦1,500/$) was 10%
   *     in PulsePay's favour. This REFUSES.
   *
   *   · WITHOUT A SPREAD there is still a perfectly good conversion — the wholesale one. The old
   *     code substituted 1.5%, which charged customers a spread no operator had set. Resolving it
   *     to ZERO removes that charge instead of inventing it.
   *
   * The asymmetry is chosen on which way each error hurts. A missing base rate stops conversion,
   * which one admin edit fixes. A missing spread now forgoes PulsePay's own margin — visible
   * immediately in the fx_spread revenue figures, and never at a customer's expense. Between
   * silently overcharging a customer and silently under-charging ourselves, only one of those is
   * ours to absorb.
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
   * Absent `fx_is_active` still means active — an existing deployment that never set the key must
   * keep working. But a configuration error forces it inactive regardless, so the one flag every
   * caller already checks also covers "there is no rate".
   */
  const activeRaw = get("fx_is_active")?.value?.trim().toLowerCase();
  const operatorActive = activeRaw === undefined ? true : activeRaw !== "false" && activeRaw !== "0";
  const isActive = configError === null && operatorActive;

  const updatedRow = baseRow ?? get("fx_markup_rate");

  /*
   * ── THE OUTBOUND DIRECTION ──────────────────────────────────────────────────
   *
   * Each key falls back INDEPENDENTLY to its inbound counterpart, so setting only the withdrawal
   * rate and leaving the withdrawal spread inherited is a valid, complete configuration. The
   * alternative — treating the pair as all-or-nothing — would force an operator who only wants to
   * change the rate to restate a spread they were happy with, and a restated value is a value that
   * silently stops tracking the one it was copied from.
   *
   * `parsePositive` for the rate and a `>= 0` check for the spread, mirroring the inbound rules
   * exactly: a zero rate is a misconfiguration, a zero spread is a legitimate choice to pass the
   * wholesale rate through.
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
     * Inheritance is unchanged, and it inherits NaN too when there is nothing to inherit.
     *
     * That is correct rather than sloppy: a withdrawal rate that falls back to an unconfigured
     * funding rate is also unconfigured, and `assertQuotable` catches it on the way into
     * `quoteUsdToNgn`. Substituting a number here would reintroduce the fallback on the outbound
     * side only, which is the harder half to notice.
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
 * Pure and synchronous so the funding route, the quote endpoint and the tests
 * all compute the identical figure from the identical input. The route must not
 * do this arithmetic itself; that is how the four readers happened.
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
 * The "quote" for funding a NAIRA card from a naira wallet: one to one, no conversion.
 *
 * ## Why a naira funding produces a quote at all
 *
 * So that there is ONE funding path instead of two. The naira and dollar card flows drifted
 * apart precisely because they were separate code: the dollar path grew settlement
 * classification, an indeterminate branch and a reconciler, and the naira path grew none of
 * them — it never called a provider at all. Giving naira a degenerate quote lets both
 * currencies share every step after this one.
 *
 * `amountUsd` is the amount in the CARD's currency, which for a naira card is naira. The field
 * name is inherited from `FxQuote` and is wrong for this case; renaming it across the FX module
 * and its tests is a larger change than this fix should carry, so it is documented here and at
 * the funding call site instead.
 *
 * No rate, no spread, and `fxSpreadNgn: 0` — there is no currency crossed, so any figure other
 * than zero would be inventing revenue. `nonCrossingQuote` in `cards/withdrawal.ts` already
 * makes the same choice for the return leg; this is its inbound twin.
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
 * Convert dollars back to naira at the FUNDING wholesale rate — no spread.
 *
 * Retained for REVERSALS, which must undo a conversion at the rate it originally
 * happened at, and for any caller that genuinely wants the wholesale figure. It is
 * NOT the customer-facing withdrawal calculation — that is `quoteUsdToNgn` below,
 * which applies the configured conversion fee.
 *
 * ## Why this deliberately does NOT use `withdrawalBaseRate`
 *
 * It reads like a USD → NGN conversion, so the outbound rate looks like the obvious fit. It is
 * not. This function undoes an INBOUND conversion: a reversal has to return the naira the
 * customer originally paid, at the rate they paid it. Applying the withdrawal rate would turn
 * every reversal into a small unintended FX trade in whichever direction the two rates differ —
 * and now that they can be configured independently, that difference is a number an operator sets
 * on purpose rather than zero.
 *
 * `cards/reversal.ts` prefers the rate recorded on the original row (`fxBaseRate`) and only falls
 * back to this. That fallback is for rows written before the rate was recorded, so it must remain
 * the funding rate, which is what those rows were converted at.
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
 * `config.withdrawalBaseRate` and `config.withdrawalMarkupRate` — the OUTBOUND pair, which
 * `getFxConfig` resolves from `fx_withdrawal_base_rate` / `fx_withdrawal_markup_rate` and falls
 * back to the inbound `fx_base_rate` / `fx_markup_rate` when the operator has not set them.
 *
 * This function used to read the inbound pair directly, and the docblock here used to say there
 * was "deliberately no second rate, no withdrawal-specific rate". That was true and is no longer:
 * funding buys dollars and withdrawal sells dollars PulsePay already holds, so one spread priced
 * one direction correctly and the other by accident. The admin panel is still the ONLY place
 * either rate is set, and there is still no customer-supplied rate — what changed is that the two
 * directions can now be priced apart, and default to identical until they are.
 *
 * There is still exactly one reader per direction. Nothing outside this module multiplies by a
 * rate; that discipline is why `fx.ts` exists.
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
  /*
   * Guarded on the same assertion as the inbound quote. The withdrawal rate inherits from the
   * funding rate, so an unconfigured funding rate makes this one unconfigured too — and a
   * withdrawal is the direction that pays a customer, so an invented rate here underpays them.
   */
  assertQuotable(config);
  const grossNgn = parseFloat((amountUsd * config.withdrawalBaseRate).toFixed(2));
  const feeNgn = parseFloat((grossNgn * config.withdrawalMarkupRate).toFixed(2));
  // Never hand back a negative amount: a markup above 100% would be a configuration
  // error, and the safe reading of it is "no proceeds", not "the customer owes us".
  const amountNgn = parseFloat(Math.max(0, grossNgn - feeNgn).toFixed(2));
  return {
    amountUsd: parseFloat(amountUsd.toFixed(2)),
    grossNgn,
    feeNgn,
    amountNgn,
    /*
     * The OUTBOUND pair is reported, not the inbound one, because these two fields are what the
     * withdrawal's `card_transactions` row stores in `fx_base_rate` / `fx_markup_rate`
     * (`cards/withdrawal.ts`). A row that recorded the funding rate while the customer was paid at
     * the withdrawal rate would make the ledger disagree with the money — and it is the row a
     * reversal later reads to decide what to give back.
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
    /*
     * The inbound and outbound rates share their rules, and share them by falling through rather
     * than by a second copy of the bounds. A withdrawal rate validated more loosely than a funding
     * rate is a hole with the same shape as the original defect this function exists to close —
     * and two copies of "100 to 100,000" would be two things to keep in step.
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

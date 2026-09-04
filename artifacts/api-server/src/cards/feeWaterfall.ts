/**
 * Where a card maintenance fee is collected from, in priority order.
 *
 * ## The defect this replaces
 *
 * The fee was debited from the customer's NGN WALLET and nowhere else, guarded by
 * `wallets.balance >= feeNgn`. So a fully funded USD card whose owner happened to hold ₦0.30 in
 * their naira wallet was, to that code, indistinguishable from a customer who would not pay:
 * charge fails → NSF → freeze → escalation → termination.
 *
 * That is what happened. One card sat frozen holding $2.18 while a ~$2 fee went uncollected, and
 * another was terminated outright with a ₦5,000 balance on it. Neither customer was short of
 * money; both were short of money *in the one place the fee logic looked*.
 *
 * A USD fee on a USD card holding USD should come off the card. That is the whole idea.
 *
 * ## Why this is a pure module
 *
 * The decision — which source, how much in which currency, at what rate — is the part that can be
 * wrong in ways that cost money, and it is the part that needs to be exhaustively testable. The
 * `UPDATE` statements that act on the decision are mechanical. Separating them means the
 * arithmetic can be tested against every awkward combination (dust balances, a zero rate, a
 * terminated card, exact-change cases) without a database and without moving anything.
 *
 * The caller executes the plan inside one transaction and re-checks each balance in the `WHERE`
 * clause, so a concurrent debit still cannot overdraw. This module decides; it does not trust.
 */

/** Where a fee can be taken from, most preferred first. */
export type FeeSource = "usd_card" | "ngn_card" | "ngn_wallet";

export interface WaterfallInput {
  /** The fee, priced in USD. The operator sets one price; every source converts from it. */
  feeUsd: number;
  /**
   * NGN per 1 USD, read at the moment of deduction.
   *
   * Passed in rather than looked up, because a historical charge must be reproducible: the row
   * records the rate it used, and re-reading a live rate later would silently re-price the past.
   */
  fxRate: number;
  /** The card the fee is FOR. Its own balance is tried first. */
  targetCard: { currency: string | null; balance: string | number; status: string } | null;
  /**
   * Any other NGN card the customer holds, tried second. Null when they have none.
   *
   * Only a spendable card counts — see `isCollectable`. Taking a fee off a terminated card is
   * both impossible at the issuer and wrong: that balance is owed back to the customer.
   */
  ngnCard?: { balance: string | number; status: string } | null;
  /** The main naira wallet, tried last. */
  walletNgn: string | number;
}

export interface WaterfallPlan {
  /** Null when no source can cover the fee — the caller then escalates as NSF. */
  source: FeeSource | null;
  /** What to debit, in the source's own currency. */
  amount: number;
  /** The currency of `amount`, so the caller cannot debit naira from a dollar balance. */
  currency: "USD" | "NGN";
  /** The fee in NGN at `fxRate`, for the ledger, whichever source paid. */
  feeNgn: number;
  /** The fee in USD, unchanged. Recorded so the statement and the debit agree. */
  feeUsd: number;
  /** The rate used, snapshotted onto the resulting row. */
  fxRate: number;
  /** Every source considered and why it was rejected. For the operator, and for tests. */
  considered: Array<{ source: FeeSource; available: number; required: number; usable: boolean; reason?: string }>;
}

/** Money rounded to cents/kobo. Fees are compared at 2dp, never at float precision. */
function round2(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

function num(v: string | number | null | undefined): number {
  if (v === null || v === undefined) return 0;
  const n = typeof v === "number" ? v : Number.parseFloat(String(v));
  return Number.isFinite(n) ? n : 0;
}

/**
 * Whether a card's balance can be drawn on at all.
 *
 * `active` and `frozen` both count, and the second is the important one: by the time a fee is
 * overdue the card has usually BEEN frozen for non-payment, and refusing to collect from a frozen
 * card would mean the freeze permanently prevents the payment that would lift it. That is a trap
 * with no exit, and it is exactly the state card #3 was in.
 *
 * `terminated` does not count. The issuer will not honour it, and that balance is money owed back
 * to the customer rather than a source of fees.
 */
export function isCollectable(status: string | null | undefined): boolean {
  const s = String(status ?? "").toLowerCase();
  return s === "active" || s === "frozen" || s.endsWith("_pending");
}

/**
 * Decide where the fee comes from.
 *
 * Order is fixed and deliberate: the card's own currency first, so the customer is charged in the
 * money they set aside for the card; then another NGN card; then the wallet, which is the account
 * they use for everything else and the one most likely to be needed elsewhere.
 *
 * Returns `source: null` when nothing can cover it — the honest outcome, and the only one that
 * should trigger the NSF escalation.
 */
export function planFeeCollection(input: WaterfallInput): WaterfallPlan {
  const feeUsd = round2(num(input.feeUsd));
  const fxRate = num(input.fxRate);
  /*
   * A non-positive rate cannot convert anything. Returning a plan of `null` — rather than a
   * naira amount of 0, or NaN — is what stops a zero rate collecting nothing while recording a
   * successful charge, which would clear the arrears without taking any money.
   */
  const rateUsable = Number.isFinite(fxRate) && fxRate > 0;
  const feeNgn = rateUsable ? round2(feeUsd * fxRate) : 0;

  const considered: WaterfallPlan["considered"] = [];
  const base = { feeNgn, feeUsd, fxRate };

  // ── STEP 1: the card's own balance, when the card is denominated in USD ──────
  const target = input.targetCard;
  const targetCurrency = String(target?.currency ?? "").toUpperCase();
  if (target && targetCurrency === "USD") {
    const available = round2(num(target.balance));
    const usable = isCollectable(target.status) && available >= feeUsd && feeUsd > 0;
    considered.push({
      source: "usd_card",
      available,
      required: feeUsd,
      usable,
      reason: !isCollectable(target.status)
        ? `card status ${target.status} cannot be debited`
        : available < feeUsd ? "insufficient card balance" : undefined,
    });
    if (usable) return { ...base, source: "usd_card", amount: feeUsd, currency: "USD", considered };
  }

  /*
   * A NGN-denominated target card is tried here too, at step 1, not step 2 — its own balance is
   * still the first place to look. `ngnCard` below is for a DIFFERENT card the customer holds.
   */
  if (target && targetCurrency && targetCurrency !== "USD") {
    const available = round2(num(target.balance));
    const usable = rateUsable && isCollectable(target.status) && available >= feeNgn && feeNgn > 0;
    considered.push({
      source: "ngn_card",
      available,
      required: feeNgn,
      usable,
      reason: !rateUsable ? "no usable FX rate"
        : !isCollectable(target.status) ? `card status ${target.status} cannot be debited`
        : available < feeNgn ? "insufficient card balance" : undefined,
    });
    if (usable) return { ...base, source: "ngn_card", amount: feeNgn, currency: "NGN", considered };
  }

  // ── STEP 2: another NGN card the customer holds ──────────────────────────────
  if (input.ngnCard) {
    const available = round2(num(input.ngnCard.balance));
    const usable = rateUsable && isCollectable(input.ngnCard.status) && available >= feeNgn && feeNgn > 0;
    considered.push({
      source: "ngn_card",
      available,
      required: feeNgn,
      usable,
      reason: !rateUsable ? "no usable FX rate"
        : !isCollectable(input.ngnCard.status) ? `card status ${input.ngnCard.status} cannot be debited`
        : available < feeNgn ? "insufficient card balance" : undefined,
    });
    if (usable) return { ...base, source: "ngn_card", amount: feeNgn, currency: "NGN", considered };
  }

  // ── STEP 3: the main naira wallet ────────────────────────────────────────────
  const wallet = round2(num(input.walletNgn));
  const walletUsable = rateUsable && wallet >= feeNgn && feeNgn > 0;
  considered.push({
    source: "ngn_wallet",
    available: wallet,
    required: feeNgn,
    usable: walletUsable,
    reason: !rateUsable ? "no usable FX rate" : wallet < feeNgn ? "insufficient wallet balance" : undefined,
  });
  if (walletUsable) return { ...base, source: "ngn_wallet", amount: feeNgn, currency: "NGN", considered };

  // Nothing can cover it. The caller escalates; this module does not decide consequences.
  return { ...base, source: null, amount: 0, currency: "NGN", considered };
}

/** One line for the operator log, naming what was tried. Keeps the cron's output diagnosable. */
export function explainPlan(plan: WaterfallPlan): string {
  if (plan.source) {
    return `collect ${plan.currency === "USD" ? "$" : "₦"}${plan.amount.toFixed(2)} from ${plan.source}`;
  }
  return `NSF — ${plan.considered.map((c) => `${c.source}: ${c.available} < ${c.required}${c.reason ? ` (${c.reason})` : ""}`).join("; ")}`;
}

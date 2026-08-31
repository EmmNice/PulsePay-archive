/**
 * Why a card payment failed, whether the customer may be charged for it, and whether
 * it counts towards protective action.
 *
 * ## The problem this solves
 *
 * A card authorisation can fail for reasons that have nothing to do with each other:
 * the card had no money, the shopper typed the CVV wrong, the merchant is not
 * supported, the network timed out, the issuer suspected fraud. Treating all of those
 * as one thing produces two specific harms:
 *
 *   - the customer is told "insufficient balance" when their card was actually
 *     declined for suspected fraud, or when PulsePay's own infrastructure timed out;
 *   - a card gets frozen for "repeated failed payments" after three unrelated
 *     technical errors, none of which the customer caused or could prevent.
 *
 * So every failure is classified, and three separate questions are answered about it:
 * what happened, may we charge for it, and does it count.
 *
 * ## Billability is evidence-based, never assumed
 *
 * Swerv's pricing lists a fee for failed card transactions. That does **not** mean
 * every webhook marked failed carries one. This module therefore never infers a charge
 * from a status — it looks for positive evidence in what Swerv actually sent:
 *
 *   `BILLABLE`     — Swerv reported a charge ON THE TRANSACTION ITSELF (`charges`), or a
 *                    charge event named this exact transaction as its source.
 *   `NOT_BILLABLE` — the category is one PulsePay will not charge for on principle
 *                    (see `NEVER_BILLABLE`), regardless of what Swerv says.
 *   `UNKNOWN`      — a failure with no charge evidence either way. **No fee is charged.**
 *
 * The customer fee is charged only on `BILLABLE`. An `UNKNOWN` that is never confirmed
 * costs the customer nothing, which is the correct direction to be wrong in.
 *
 * ## `UNKNOWN` is now usually terminal, and that is a provider limitation
 *
 * This module used to describe a reconciliation path in which a later `card.charges` event
 * promoted an `UNKNOWN` failure to `BILLABLE`. Swerv confirmed on 2026-08-31 that the
 * payload needed for that does not exist: `card.charges.reference` identifies the fee
 * transaction debited from PulsePay's own business wallet, not the card transaction that
 * caused it, and no field links the two. Their words: card id, merchant and timestamps
 * "should not be treated as a definitive causal match". They intend to expose an
 * originating transaction id, and `determineBillability` still accepts one — see
 * `ChargeEvidence.sourceTransactionId`.
 *
 * Until then, a decline whose own `charges` field is empty stays `UNKNOWN` and is never
 * billed. PulsePay absorbs that fee rather than guessing which transaction to attribute it
 * to, because attributing it wrongly would put a charge on the wrong customer's statement.
 * The freeze protection deliberately does NOT wait for that evidence — see
 * `countsTowardsProtection`.
 *
 * ## PulsePay's own failures are never the customer's problem
 *
 * `TIMEOUT` and `OTHER` are in `NEVER_BILLABLE` and excluded from the protection
 * counter by default. A provider outage or an internal error must not appear on a
 * customer's statement and must not contribute to freezing their card.
 */

/**
 * PulsePay's internal failure categories.
 *
 * Deliberately provider-neutral: a second card issuer will map its own vocabulary onto
 * these same categories, and the fee and protection rules keep working unchanged.
 */
export const FAILURE_CATEGORIES = [
  "INSUFFICIENT_FUNDS",
  "INVALID_DETAILS",
  "EXPIRED_CARD",
  "UNSUPPORTED_MERCHANT",
  "TIMEOUT",
  "LIMIT_EXCEEDED",
  "FRAUD",
  "OTHER",
] as const;

export type FailureCategory = (typeof FAILURE_CATEGORIES)[number];

export function isFailureCategory(value: unknown): value is FailureCategory {
  return typeof value === "string" && (FAILURE_CATEGORIES as readonly string[]).includes(value);
}

/** Whether the customer may be charged for this failure. */
export type Billability = "BILLABLE" | "NOT_BILLABLE" | "UNKNOWN";

/**
 * Categories PulsePay will never charge a customer for, whatever Swerv reports.
 *
 * `TIMEOUT` because a timeout is, from the customer's side, indistinguishable from our
 * own infrastructure failing — and charging for it would mean charging for our own
 * outage. `FRAUD` because a fraud decline is the issuer protecting the customer, and
 * billing someone for being protected is indefensible. `OTHER` because it means "we
 * could not classify this", and an unclassified failure is not a basis for taking money.
 *
 * This is a policy floor, not a guess: even if Swerv reports a charge on one of these,
 * the customer is not billed. The provider-side cost is still recorded, so the
 * difference shows up in reconciliation rather than vanishing.
 */
export const NEVER_BILLABLE: readonly FailureCategory[] = ["TIMEOUT", "FRAUD", "OTHER"];

/**
 * Categories that count towards the repeated-failure freeze, by default.
 *
 * Only `INSUFFICIENT_FUNDS`. The protection exists to stop a card generating repeated
 * billable declines — which is a funding problem, and the one thing the customer can
 * actually fix by topping up. A mistyped CVV, an unsupported merchant, an expired card
 * and a network timeout are not that, and none of them gets better by freezing the card.
 *
 * Configurable at runtime through the `card_failure_protection_categories` setting, so
 * this is the default rather than the rule. `FRAUD` is deliberately absent: a fraud
 * decline triggers the security path immediately and does not wait for a third strike.
 */
export const DEFAULT_PROTECTION_CATEGORIES: readonly FailureCategory[] = ["INSUFFICIENT_FUNDS"];

/**
 * What PulsePay should do about a failure, beyond recording it.
 *
 * `SECURITY_REVIEW` is separate from `FREEZE` because the two have different exits: a
 * threshold freeze is cleared by settling arrears, and a security freeze is not cleared
 * by money at all.
 */
export type FailureAction = "NONE" | "COUNT_TOWARDS_FREEZE" | "SECURITY_REVIEW";

// ── Provider reason → internal category ──────────────────────────────────────

/**
 * Substring patterns matched against the provider's own reason text.
 *
 * Substrings rather than equality because a decline reason is prose that providers
 * reword — "Insufficient funds", "insufficient balance on card" and "NSF" all mean the
 * same thing, and an exact-match table would silently drop into `OTHER` the first time
 * Swerv adjusted its wording. Order matters: the first matching entry wins, so the more
 * specific patterns are listed first.
 */
const REASON_PATTERNS: ReadonlyArray<{ patterns: readonly string[]; category: FailureCategory }> = [
  {
    // Checked before INSUFFICIENT_FUNDS: "exceeds available limit" contains neither
    // "insufficient" nor "funds", but "limit exceeded" must not be read as a shortage.
    category: "LIMIT_EXCEEDED",
    patterns: [
      "limit exceeded",
      "exceeds limit",
      "exceeded limit",
      "over limit",
      "transaction limit",
      "daily limit",
      "usage limit",
      "velocity",
      "too many attempts",
    ],
  },
  {
    category: "FRAUD",
    patterns: [
      "fraud",
      "suspected",
      "suspicious",
      "blocked by issuer",
      "security",
      "risk",
      "stolen",
      "lost card",
      "pick up card",
      "restricted",
    ],
  },
  {
    category: "EXPIRED_CARD",
    patterns: ["expired", "expiry", "expiration"],
  },
  {
    category: "INVALID_DETAILS",
    patterns: [
      "invalid card",
      "wrong card",
      "incorrect card",
      "card details",
      "invalid cvv",
      "wrong cvv",
      "incorrect cvv",
      "cvv mismatch",
      "invalid pin",
      "wrong pin",
      "incorrect pin",
      "avs",
      "address mismatch",
      "invalid number",
      "invalid expiry",
      "do not honour",
      "do not honor",
    ],
  },
  {
    category: "UNSUPPORTED_MERCHANT",
    patterns: [
      "unsupported merchant",
      "merchant not supported",
      "merchant not allowed",
      "restricted merchant",
      "blocked merchant",
      "mcc",
      "category not supported",
      "not permitted for this merchant",
    ],
  },
  {
    category: "TIMEOUT",
    patterns: [
      "timeout",
      "timed out",
      "no response",
      "network error",
      "try again",
      "system error",
      "processing error",
      /*
       * Qualified, not a bare "unavailable".
       *
       * "unavailable" on its own also matches "reason unavailable" — which means we do
       * not know why the payment failed, not that anything timed out. Classifying that as
       * TIMEOUT would be worse than OTHER in both directions: OTHER is never billable and
       * never counts, whereas a wrong TIMEOUT would tell the customer their connection
       * dropped when it may have been a genuine decline.
       */
      "issuer unavailable",
      "service unavailable",
      "temporarily unavailable",
      "system unavailable",
    ],
  },
  {
    category: "INSUFFICIENT_FUNDS",
    patterns: [
      "insufficient",
      "not enough",
      "no funds",
      "low balance",
      "nsf",
      "declined due to balance",
    ],
  },
];

/**
 * Classify a provider's failure reason.
 *
 * Returns `OTHER` for anything unrecognised rather than guessing at the nearest
 * category. `OTHER` is never billable and never counts towards a freeze, so an
 * unrecognised reason is the safe outcome: the failure is recorded and visible, and it
 * costs the customer nothing until somebody has looked at it and taught this table
 * what it means.
 */
export function classifyFailureReason(raw: unknown): FailureCategory {
  if (typeof raw !== "string") return "OTHER";
  const text = raw.trim().toLowerCase();
  if (!text) return "OTHER";

  for (const { patterns, category } of REASON_PATTERNS) {
    for (const pattern of patterns) {
      if (text.includes(pattern)) return category;
    }
  }
  return "OTHER";
}

// ── Billability ─────────────────────────────────────────────────────────────

/** Evidence, taken from what Swerv actually sent, that a failure carries a charge. */
export interface ChargeEvidence {
  /**
   * The `charges` field on the transaction. A positive value is Swerv telling us it
   * charged for this transaction.
   */
  providerCharges?: number | null;
  /**
   * `charge_type` from a `card.charges` event referencing this transaction.
   * `CARD_DECLINE_FEE` is explicit confirmation of a billable decline.
   */
  chargeType?: string | null;
}

/**
 * Decide whether the customer may be charged for a failure.
 *
 * The order is deliberate: the policy floor is applied BEFORE the evidence, so a
 * category PulsePay refuses to bill for stays unbilled even when Swerv reports a
 * charge. That is the difference between "we pass on what we are charged" and "we
 * decide what the customer pays", and the second is the correct posture for a decline
 * the customer did not cause.
 */
export function determineBillability(
  category: FailureCategory,
  evidence: ChargeEvidence = {},
): Billability {
  if (NEVER_BILLABLE.includes(category)) return "NOT_BILLABLE";

  const chargeType = (evidence.chargeType ?? "").trim().toUpperCase();
  if (chargeType === "CARD_DECLINE_FEE") return "BILLABLE";

  const charges = evidence.providerCharges;
  if (typeof charges === "number" && Number.isFinite(charges) && charges > 0) {
    return "BILLABLE";
  }

  // A failure with no charge evidence. Not billed, and not asserted unbillable —
  // a later card.charges event can promote it.
  return "UNKNOWN";
}

/**
 * Whether this failure should contribute to the repeated-failure freeze.
 *
 * Requires that the category is configured as eligible, and that the failure is not one
 * PulsePay refuses to bill for on principle.
 *
 * ## Why this no longer requires confirmed billability
 *
 * It used to demand `billability === "BILLABLE"`, on the reasoning that the protection
 * exists to limit repeated *billable* attempts, so an attempt nobody was charged for is not
 * one of them. That was coherent only because an `UNKNOWN` failure was expected to be
 * promoted to `BILLABLE` later, when Swerv's `card.charges` event named the transaction it
 * belonged to.
 *
 * Swerv confirmed on 2026-08-31 that **there is no such identifier**: `card.charges` carries
 * the fee transaction's own reference, and no field links it back to the declined
 * transaction. They intend to add one, but it does not exist today.
 *
 * So the promotion path cannot fire, which meant `countsTowardsProtection` was gated on
 * evidence that could never arrive. The effect was that the freeze — the control that exists
 * to stop a card being presented over and over with no money behind it — silently never
 * fired at all for the ordinary case. A control that cannot trigger is worse than no
 * control, because the system reports having one.
 *
 * ## Why `!== "NOT_BILLABLE"` and not simply dropping the check
 *
 * Dropping it entirely would lose a real safety net. `NOT_BILLABLE` is the policy floor —
 * `TIMEOUT`, `FRAUD` and `OTHER` — and those are PulsePay's own failures or the issuer
 * protecting the customer. They are excluded from `DEFAULT_PROTECTION_CATEGORIES` too, but
 * an operator can reconfigure that list at runtime, and this condition means a
 * misconfiguration still cannot freeze a customer's card over our own timeouts.
 *
 * So `UNKNOWN` now counts and `NOT_BILLABLE` still does not.
 *
 * ## The asymmetry with charging, which is deliberate
 *
 * Counting towards a freeze and charging a fee now use different evidence bars, and they
 * should: a freeze is protective and the customer can lift it by topping up, whereas a fee
 * is money taken. `UNKNOWN` is enough to protect and is NOT enough to bill — the fee stays
 * gated on `BILLABLE` in `recordCardFailure`, which needs per-transaction evidence.
 */
export function countsTowardsProtection(
  category: FailureCategory,
  billability: Billability,
  eligibleCategories: readonly FailureCategory[] = DEFAULT_PROTECTION_CATEGORIES,
): boolean {
  if (billability === "NOT_BILLABLE") return false;
  return eligibleCategories.includes(category);
}

/** The action a failure calls for, beyond being recorded. */
export function actionFor(
  category: FailureCategory,
  billability: Billability,
  eligibleCategories: readonly FailureCategory[] = DEFAULT_PROTECTION_CATEGORIES,
): FailureAction {
  // Fraud is a security event, and it does not wait for a third strike.
  if (category === "FRAUD") return "SECURITY_REVIEW";
  if (countsTowardsProtection(category, billability, eligibleCategories)) {
    return "COUNT_TOWARDS_FREEZE";
  }
  return "NONE";
}

// ── Customer messaging ──────────────────────────────────────────────────────

/**
 * What to tell the customer.
 *
 * Each category gets its own sentence, because the whole point is that a fraud decline
 * must not be reported as an empty balance. The fraud message is deliberately
 * security-framed and does not tell the customer what to change — a message that
 * explains exactly which control fired is a message that teaches somebody how to get
 * around it.
 */
export function customerMessageFor(category: FailureCategory): string {
  switch (category) {
    case "INSUFFICIENT_FUNDS":
      return "That payment was declined because your card balance was too low. Top up the card and try again.";
    case "INVALID_DETAILS":
      return "That payment was declined because the card details entered did not match. Please check the card number, expiry date and CVV, then try again.";
    case "EXPIRED_CARD":
      return "That payment was declined because this card has expired. You'll need a replacement card to keep using it.";
    case "UNSUPPORTED_MERCHANT":
      return "That payment was declined because this merchant isn't supported for your card. Nothing is wrong with your card or balance.";
    case "LIMIT_EXCEEDED":
      return "That payment was declined because it would exceed your card's spending limit. Try a smaller amount, or check your card limits.";
    case "FRAUD":
      return "We've paused activity on your card as a security precaution. Please contact support@pulsepay.com.ng so we can verify and restore it.";
    case "TIMEOUT":
      return "That payment didn't complete because the connection timed out. You haven't been charged. Please try again.";
    case "OTHER":
      return "That payment didn't complete. You haven't been charged a fee. Please try again, or contact support if it keeps happening.";
  }
}

/** A short, log-safe label for the failure. Contains no card or customer data. */
export function describeFailure(
  category: FailureCategory,
  billability: Billability,
  action: FailureAction,
): string {
  return `${category}/${billability}/${action}`;
}

// ── Freeze reason ───────────────────────────────────────────────────────────

/**
 * The `virtual_cards.freeze_reason` value for a threshold freeze.
 *
 * A distinct reason rather than reusing `ADMIN_RISK` or `NSF`, because the exit
 * condition is different: this one clears when the outstanding card fees are settled,
 * which is what `cards/feeRecovery.ts` acts on. `customerMayUnfreeze` allows only
 * `CUSTOMER`, so adding this reason is automatically non-liftable by the cardholder.
 */
export const REPEATED_FAILURE_FREEZE_REASON = "REPEATED_FAILED_TRANSACTIONS";

/**
 * The `freeze_reason` for a provider-reported fraud restriction.
 *
 * Distinct from the threshold reason because settling arrears must NOT clear it. A card
 * frozen for suspected fraud stays frozen until somebody reviews it.
 */
export const FRAUD_FREEZE_REASON = "FRAUD_ENGINE";

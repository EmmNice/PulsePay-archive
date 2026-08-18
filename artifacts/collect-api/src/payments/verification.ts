/**
 * The verification gates.
 *
 * Everything between "a provider told us something" and "a merchant's balance
 * moves". Pure functions: no database, no HTTP, no clock. The engine does the I/O
 * and asks this module for the decision, so the decision itself can be exhaustively
 * tested and read in one place.
 *
 * THE FIVE GATES, IN ORDER
 *
 *   1. AUTHENTICATE   the delivery is signed by the provider          (adapter)
 *   2. DEDUPE         we have not already processed this provider txn (database)
 *   3. ACKNOWLEDGE    persist the raw delivery, then answer 200       (engine)
 *   4. VERIFY         server-to-server, provider is the authority     (engine)
 *   5. MATCH          exact agreement before any state changes        (here)
 *
 *   Gate 3 is placed before 4 on purpose. A provider that does not get a prompt
 *   acknowledgement retries, and retries while we are mid-verify are how one inflow
 *   becomes several concurrent credit attempts. Persisting the raw body first means
 *   an acknowledgement never loses information: if the process dies immediately
 *   after, the reconciliation sweep still finds the delivery.
 *
 * WHY A WEBHOOK CAN NEVER CREDIT ANYTHING
 *
 *   A webhook body is a claim. The only authority on an amount is a server-to-server
 *   verify against the provider. The consumer platform in this repository fell back
 *   to the webhook body's amount when the verify carried none, which meant an
 *   attacker-chosen figure won precisely when verification had nothing to say. Gate 5
 *   takes the verified amount and nothing else.
 *
 * WHY A LYING WEBHOOK DOES NOT BLOCK A REAL PAYMENT
 *
 *   Subtle and important. The webhook's reported amount is compared to the verified
 *   amount, and a disagreement raises a discrepancy — but it does NOT withhold the
 *   credit, because the verified figure is authoritative and the webhook is not.
 *
 *   If a mismatch blocked the credit, anyone able to guess a reference could stop a
 *   merchant being paid by sending a wrong-amount delivery. Denial of settlement is a
 *   real attack, and "fail closed" applied to the wrong input creates it.
 */
import {
  type Money,
  type CurrencyCode,
  equals as moneyEquals,
  subtract,
  toDecimalString,
} from "../money/index.js";
import type { VerifiedCollection } from "../providers/types.js";
import type { DataEnvironment } from "../config/env.js";

/**
 * What we believe should arrive, assembled by the engine before it asks for a
 * decision.
 *
 * `expectedAmount` is NOT always the payment amount, and conflating the two is a
 * live defect rather than a theoretical one. For a dynamic virtual account the
 * provider presents the payer a fee-inclusive figure — a ₦100 payment is collected
 * as ₦102 — so the expectation is what the provider told the payer to send. The
 * engine resolves that and passes it here.
 */
export interface Expectation {
  readonly paymentPublicId: string;
  readonly businessId: number;
  readonly environment: DataEnvironment;
  readonly expectedAmount: Money;
  readonly currency: CurrencyCode;
  /** Where the expectation came from, so a mismatch report can explain itself. */
  readonly amountSource: "payment_amount" | "provider_quoted_transfer_amount" | "payer_chosen";
}

/** The webhook's own claim, carried for comparison only. Never for crediting. */
export interface DeliveryClaim {
  readonly providerEventId: string;
  readonly reportedAmount: Money | null;
  readonly environment: DataEnvironment;
}

export type MatchOutcome =
  /** Every gate agrees. The only outcome that may move money. */
  | { readonly kind: "credit"; readonly amount: Money; readonly discrepancies: readonly Discrepancy[] }
  /** Money arrived but something disagrees. Held for resolution, never dropped. */
  | { readonly kind: "hold"; readonly reason: HoldReason; readonly detail: string }
  /** The provider says this did not succeed. Not a hold: there is nothing to hold. */
  | { readonly kind: "reject"; readonly reason: RejectReason; readonly detail: string };

export type HoldReason =
  | "underpaid"
  | "overpaid"
  | "currency_mismatch"
  | "environment_mismatch"
  | "unattributed";

export type RejectReason = "provider_declined" | "provider_pending";

/**
 * A disagreement recorded alongside a credit.
 *
 * Present because "we credited, and here is what did not line up" is a different
 * and more useful record than either silently crediting or refusing.
 */
export interface Discrepancy {
  readonly kind: "webhook_amount_disagrees_with_verify" | "charged_amount_exceeds_amount";
  readonly detail: string;
}

/**
 * Exact equality. There is deliberately no tolerance parameter.
 *
 * A tolerance would be a systematic leak: every payment within the band silently
 * loses or gains the difference, it accrues in our favour or the merchant's
 * depending on the sign, and nothing reports it because nothing considers it an
 * error. Since amounts are integer minor units there is also nothing to be tolerant
 * of — no rounding has occurred by the time a value reaches here, because
 * `moneyFromProvider` refuses a value it cannot represent exactly.
 */
function amountsAgree(a: Money, b: Money): boolean {
  return moneyEquals(a, b);
}

/**
 * Gate 5.
 *
 * Called only after the delivery has been authenticated, deduplicated,
 * acknowledged and verified server-to-server. Everything it needs is an argument,
 * so the ordering of the earlier gates is the engine's responsibility and this
 * function cannot be made to guess.
 */
export function matchVerifiedCollection(
  verified: VerifiedCollection,
  expectation: Expectation,
  claim: DeliveryClaim | null,
): MatchOutcome {
  /*
   * Status first, and with no charity.
   *
   * `pending` is not a failure and must not be recorded as one — the reconciliation
   * sweep will come back to it. It is separated from `provider_declined` because the
   * two produce different merchant-facing statements, and telling a customer their
   * payment failed when it is merely in flight is a false statement we would then
   * have to retract.
   */
  if (verified.status === "failed") {
    return {
      kind: "reject",
      reason: "provider_declined",
      detail: verified.declineReason
        ? `Provider declined: ${verified.declineReason}`
        : `Provider reported status "${verified.providerStatusRaw}".`,
    };
  }
  if (verified.status !== "successful") {
    return {
      kind: "reject",
      reason: "provider_pending",
      detail:
        `Provider reported "${verified.providerStatusRaw}", which is not a decision. ` +
        "Left for the reconciliation sweep rather than recorded as an outcome.",
    };
  }

  /*
   * Environment agreement.
   *
   * A sandbox provider transaction must never be able to credit a production payment.
   * Row-level security already isolates the two, but that isolation depends on the
   * environment being asserted correctly at the boundary — this is the assertion that
   * a delivery arriving on one environment's ingest path is not attributed to the
   * other's data. It is a hold rather than a reject because if this ever fires,
   * something upstream is wrong and the delivery must not be discarded.
   */
  if (claim && claim.environment !== expectation.environment) {
    return {
      kind: "hold",
      reason: "environment_mismatch",
      detail:
        `Delivery arrived on the ${claim.environment} path but payment ` +
        `${expectation.paymentPublicId} belongs to ${expectation.environment}. ` +
        "Held; this indicates a misrouted delivery or a misconfigured key.",
    };
  }

  // Currency before amount: comparing two Money values of different currencies is
  // meaningless, and the money module refuses it rather than coercing.
  if (verified.amount.currency !== expectation.currency) {
    return {
      kind: "hold",
      reason: "currency_mismatch",
      detail:
        `Provider settled ${verified.amount.currency} against a ` +
        `${expectation.currency} payment. Held: a cross-currency credit would require ` +
        "a rate we do not hold and have not been asked to apply.",
    };
  }

  if (!amountsAgree(verified.amount, expectation.expectedAmount)) {
    const difference = subtract(verified.amount, expectation.expectedAmount);
    const short = difference.minor < 0;
    /*
     * Both directions are held, and neither is a rounding problem.
     *
     * UNDERPAID: the payer sent less. Crediting the expected amount would credit money
     * that is not there. Crediting the received amount would mark a payment complete
     * that is not, which for a merchant fulfilling an order is worse.
     *
     * OVERPAID: the payer sent more, and this is the one that is quietly tempting to
     * ignore. Crediting only the expected amount leaves the surplus in our balance
     * with no record — that is keeping a payer's money, and it reconciles against
     * nothing. The surplus is held so a human decides between refund and credit.
     */
    return {
      kind: "hold",
      reason: short ? "underpaid" : "overpaid",
      detail:
        `Expected ${toDecimalString(expectation.expectedAmount)} ` +
        `(${expectation.amountSource}) but the provider verified ` +
        `${toDecimalString(verified.amount)}. ` +
        `${short ? "Shortfall" : "Surplus"} ${toDecimalString({
          minor: Math.abs(difference.minor),
          currency: difference.currency,
        })}. Held for resolution; neither figure is credited.`,
    };
  }

  /*
   * Discrepancies that are recorded but do not withhold the credit.
   *
   * The distinction is which input is authoritative. The verify is; a webhook body and
   * a `charged_amount` are not. Withholding a credit on a non-authoritative
   * disagreement would hand anyone who can send us a delivery the ability to stop a
   * merchant being paid.
   */
  const discrepancies: Discrepancy[] = [];

  if (
    claim?.reportedAmount &&
    claim.reportedAmount.currency === verified.amount.currency &&
    !amountsAgree(claim.reportedAmount, verified.amount)
  ) {
    discrepancies.push({
      kind: "webhook_amount_disagrees_with_verify",
      detail:
        `Delivery ${claim.providerEventId} reported ` +
        `${toDecimalString(claim.reportedAmount)} but the verify returned ` +
        `${toDecimalString(verified.amount)}. The verified figure is used. ` +
        "Recorded because a persistent disagreement means either a provider defect or " +
        "a forged delivery that passed authentication.",
    });
  }

  if (
    verified.amountCharged &&
    verified.amountCharged.currency === verified.amount.currency &&
    verified.amountCharged.minor > verified.amount.minor
  ) {
    // Normal for a fee-inclusive collection, so it is information rather than a
    // problem. Recorded so the fee reconciliation has the figure without a re-read.
    discrepancies.push({
      kind: "charged_amount_exceeds_amount",
      detail:
        `Payer was charged ${toDecimalString(verified.amountCharged)} against a ` +
        `settled amount of ${toDecimalString(verified.amount)}.`,
    });
  }

  return { kind: "credit", amount: verified.amount, discrepancies };
}

/**
 * Gate 1, as a decision rather than a boolean.
 *
 * Fails closed in every direction: an absent signature, an absent configured secret,
 * and an unrecognised scheme all produce `reject`. There is no "assume valid because
 * we cannot check", which is the shape of every webhook forgery — and it is the
 * branch that gets added under deadline pressure when the signature scheme is
 * unconfirmed, which is exactly our situation (`FLW-WEBHOOK-SIG`).
 */
export interface DeliveryAuthentication {
  readonly authenticated: boolean;
  readonly reason?: string;
}

export function gateAuthentication(
  auth: DeliveryAuthentication,
): { readonly kind: "pass" } | { readonly kind: "reject"; readonly detail: string } {
  if (auth.authenticated) return { kind: "pass" };
  return {
    kind: "reject",
    detail:
      auth.reason ??
      "The delivery could not be authenticated. Rejected without inspecting the body.",
  };
}

/**
 * Gate 2, as a decision.
 *
 * The key is the provider's PER-TRANSACTION id, never the merchant reference. On a
 * static virtual account the provider returns the same reference on every inflow, so
 * deduplicating on that would treat a merchant's second genuine payment as a replay
 * of the first and drop it silently — money received and never credited, with no
 * error raised anywhere.
 */
export function gateDeduplication(
  providerEventId: string,
  alreadyProcessed: boolean,
): { readonly kind: "pass" } | { readonly kind: "duplicate" } | { readonly kind: "reject"; readonly detail: string } {
  if (providerEventId.trim().length === 0) {
    /*
     * A delivery with no provider transaction id cannot be deduplicated at all, so
     * accepting it would permit an unbounded number of credits from replaying one
     * body. It is rejected rather than held, and the reconciliation sweep is the
     * safety net: it reads from the provider's own list and needs no delivery.
     */
    return {
      kind: "reject",
      detail:
        "The delivery carries no provider transaction id, so it cannot be deduplicated. " +
        "Rejected; the reconciliation sweep will find the inflow from the provider's own record.",
    };
  }
  return alreadyProcessed ? { kind: "duplicate" } : { kind: "pass" };
}

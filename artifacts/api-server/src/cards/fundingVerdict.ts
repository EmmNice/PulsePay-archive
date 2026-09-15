/**
 * What to do about a card funding whose outcome PulsePay never learned.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## The state this resolves
 *
 * Swerv answer `POST /cards/{id}/fund` with `PROCESSING`, which is not a settled state. The
 * funding route handles that correctly and conservatively: it keeps the wallet debit, refuses
 * to credit the card locally — a refund would double-pay if the issuer did apply it — raises
 * a `critical` `card_funding_indeterminate` event, and answers HTTP 202 "we are still
 * confirming this funding".
 *
 * Nothing then resolved it. Five such events existed for one customer, none acknowledged, and
 * HTTP 202 was the last thing that customer ever heard. In practice a webhook settled the
 * balance seconds later, but no code verified that, closed the alert, or would have noticed
 * if the webhook had never arrived.
 *
 * ## Why the decision logic is a separate, pure module
 *
 * Because it decides whether a customer gets money back, and that decision has to be
 * readable and testable on its own. No import of `../db` — see `cards/issuerLedgerMatch.ts`
 * for the same split and the same reason.
 *
 * ## The rule that matters most
 *
 * **A financial decision requires a stated provider verdict. Silence is not a verdict.**
 *
 * "The webhook has not arrived" and "the provider says it failed" are different facts, and
 * only the second one authorises returning money. This is the exact mistake the bill
 * reconcilers made before `migrate_reconciliation.ts`: after thirty minutes, a `processing`
 * row the provider would not confirm was refunded on the assumption that nothing had
 * happened — and a 9PSB vend takes up to 45 seconds and succeeds, so the assumption was
 * false often enough to matter. The customer kept the airtime and got their money back.
 *
 * So `PROCESSING`, `NETWORK_ERROR` and `UNKNOWN` never authorise anything. They are asked
 * again, and escalated to a human when they outlive the SLA.
 */

import { mapSwervFundingStatus } from "../payment/adapters/swerv/status.js";

/**
 * What the provider said when asked about a specific funding.
 *
 * `NOT_FOUND` is separated from `FAILED` on purpose. "I have no record of this" and "I tried
 * and it did not work" are different statements: the first can be eventual consistency on a
 * transaction seconds old, and only becomes evidence once enough time has passed that the
 * provider would certainly know.
 */
export type ProviderFundingVerdict =
  | "SUCCESS"
  | "FAILED"
  | "PROCESSING"
  | "NOT_FOUND"
  | "NETWORK_ERROR"
  | "UNKNOWN";

export type ReconcilerAction =
  /** The issuer applied it. Settle our record; the balance follows the issuer, not us. */
  | "SETTLE_SUCCESS"
  /** Provably did not happen. Queue the customer's money for an APPROVED refund. */
  | "FLAG_FOR_REFUND"
  /** No verdict yet. Ask again later. No financial effect. */
  | "RETRY"
  /** Outlived its SLA without a verdict. A human decides. No financial effect. */
  | "ESCALATE";

export interface FundingDecision {
  action: ReconcilerAction;
  /** Recorded on the row, so an operator reads the reasoning rather than inferring it. */
  reason: string;
  /**
   * Whether this action moves — or queues the movement of — customer money.
   *
   * Asserted in the tests against the verdict that produced it: no decision derived from
   * `PROCESSING`, `NETWORK_ERROR` or `UNKNOWN` may ever carry `true`.
   */
  financial: boolean;
  /**
   * May the refund be returned to the wallet WITHOUT waiting for a human to approve it?
   *
   * ── WHY THIS IS NARROWER THAN `FLAG_FOR_REFUND` ─────────────────────────────────────────
   *
   * A production incident is the reason this field exists. Two fundings failed at the issuer,
   * were correctly flagged `REFUND_REQUIRED`, raised critical alerts — and then sat there,
   * because returning the money required an approval nobody gave. The customer was ₦2,500 out
   * of pocket with the system behaving exactly as designed. A control that no one actions is
   * indistinguishable from losing the money.
   *
   * So the approval gate is kept, but only where it is doing real work: where the evidence is
   * an ABSENCE rather than a statement. `true` is returned for exactly one case —
   *
   *   the issuer explicitly answered FAILED, for a record matched on its OWN identifier.
   *
   * That is the provider stating, about a transaction it has positively identified, that it did
   * not happen. There is nothing a human adds to that judgement; they can only be slower.
   *
   * `NOT_FOUND` stays manual even after the grace period, and the distinction is deliberate.
   * "I have no record" is weaker than "I tried and failed": it can also mean the lookup key was
   * wrong, or that the funding landed under an identifier we never learned. Refunding on absence
   * risks paying money back that was, in fact, delivered — so a person still looks at those.
   *
   * Everything non-financial is `false` by construction, and the tests assert that no decision
   * carrying `financial: false` may ever carry `autoRefundable: true`.
   */
  autoRefundable: boolean;
}

export interface FundingDecisionInput {
  verdict: ProviderFundingVerdict;
  /** Age of the funding attempt, in minutes. */
  ageMinutes: number;
  /**
   * How long an unresolved funding may go without a verdict before a human is told.
   * Not a licence to act — an ESCALATE carries no financial effect.
   */
  slaMinutes: number;
  /**
   * How old a `NOT_FOUND` must be before absence counts as evidence.
   *
   * Below this, "no record" is indistinguishable from a transaction the provider has not
   * finished writing, and a refund on that basis is a refund on a race.
   */
  notFoundGraceMinutes: number;
  /**
   * Whether the lookup was matched on the provider's own identifier.
   *
   * A verdict reached by matching an amount inside a time window is a guess with arithmetic
   * in it: two ₦2,000 fundings a minute apart are indistinguishable that way. Only an
   * identifier match may support a financial decision — anything else is downgraded, however
   * confident it looks.
   */
  matchedOnProviderIdentifier: boolean;
}

export function decideFundingAction(input: FundingDecisionInput): FundingDecision {
  const { verdict, ageMinutes, slaMinutes, notFoundGraceMinutes } = input;
  const pastSla = ageMinutes >= slaMinutes;

  switch (verdict) {
    case "SUCCESS": {
      /*
       * Settling requires an identifier match. A funding "found" only by amount and window
       * could be a DIFFERENT funding of the same amount — and settling this record against
       * that one would mark a genuinely unresolved debit as delivered, which is how a real
       * loss stops being visible.
       */
      if (!input.matchedOnProviderIdentifier) {
        return {
          action: pastSla ? "ESCALATE" : "RETRY",
          reason:
            "the issuer reports a matching funding, but it was matched on amount and time " +
            "rather than on its own identifier, which is not specific enough to settle a debit",
          financial: false,
          autoRefundable: false,
        };
      }
      return {
        action: "SETTLE_SUCCESS",
        reason: "the issuer confirms this funding COMPLETED, matched on its own identifier",
        financial: false,
        autoRefundable: false,
      };
    }

    case "FAILED": {
      if (!input.matchedOnProviderIdentifier) {
        return {
          action: pastSla ? "ESCALATE" : "RETRY",
          reason:
            "a failed funding was matched on amount and time rather than on its own " +
            "identifier — too weak to return money on",
          financial: false,
          autoRefundable: false,
        };
      }
      return {
        action: "FLAG_FOR_REFUND",
        reason: "the issuer states this funding FAILED, matched on its own identifier",
        financial: true,
        // The provider positively identified the transaction and said it did not happen.
        // Nothing a human reviews changes that, so the money goes back automatically.
        autoRefundable: true,
      };
    }

    case "NOT_FOUND": {
      /*
       * Absence becomes evidence only with age. Before the grace period this is
       * indistinguishable from a record the provider has not written yet.
       */
      if (ageMinutes < notFoundGraceMinutes) {
        return {
          action: "RETRY",
          reason:
            `the issuer has no record of this funding, but it is only ${Math.floor(ageMinutes)} ` +
            `minutes old — absence is not yet evidence`,
          financial: false,
          autoRefundable: false,
        };
      }
      return {
        action: "FLAG_FOR_REFUND",
        reason:
          `the issuer has no record of this funding after ${Math.floor(ageMinutes)} minutes, ` +
          `so it never reached them`,
        financial: true,
        /*
         * Deliberately NOT auto-refundable. Absence can also mean we asked with the wrong key,
         * or that the funding landed under an identifier we never learned — so returning the
         * money on it risks refunding a delivery that actually happened. A person looks.
         */
        autoRefundable: false,
      };
    }

    /*
     * The three that never authorise anything.
     *
     * `PROCESSING` is the provider explicitly saying "not yet". `NETWORK_ERROR` is us failing
     * to ask. `UNKNOWN` is an answer we could not classify. None of them is a statement about
     * where the money is, and a refund on any of them is a refund on silence.
     */
    case "PROCESSING":
      return {
        action: pastSla ? "ESCALATE" : "RETRY",
        reason: pastSla
          ? `the issuer still reports PROCESSING after ${Math.floor(ageMinutes)} minutes — a human must decide`
          : "the issuer still reports PROCESSING; asking again",
        financial: false,
        autoRefundable: false,
      };

    case "NETWORK_ERROR":
      return {
        action: pastSla ? "ESCALATE" : "RETRY",
        reason: pastSla
          ? `the issuer could not be reached for ${Math.floor(ageMinutes)} minutes — a human must decide`
          : "the issuer could not be reached; asking again",
        financial: false,
        autoRefundable: false,
      };

    case "UNKNOWN":
    default:
      return {
        action: pastSla ? "ESCALATE" : "RETRY",
        reason: pastSla
          ? `the issuer's answer could not be classified after ${Math.floor(ageMinutes)} minutes — a human must decide`
          : "the issuer's answer could not be classified; asking again",
        financial: false,
        autoRefundable: false,
      };
  }
}

/**
 * Turn a provider transaction lookup into a verdict.
 *
 * Pure: the caller does the I/O and hands over what it found. `null` means the lookup
 * completed and found nothing — distinct from a lookup that could not be performed, which the
 * caller reports as `NETWORK_ERROR` without calling this.
 */
export function classifyProviderFundingRecord(
  record: { status?: string | null; category?: string | null } | null,
): ProviderFundingVerdict {
  if (!record) return "NOT_FOUND";
  switch (mapSwervFundingStatus(record.status)) {
    case "SUCCESS":
      return "SUCCESS";
    case "DECLINED":
    case "FAILED":
    case "REVERSED":
      return "FAILED";
    case "PENDING":
      return "PROCESSING";
    default:
      return "UNKNOWN";
  }
}

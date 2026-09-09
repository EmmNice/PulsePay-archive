/**
 * What Swerv's answer to `POST /cards/{id}/fund` actually means.
 *
 * ## The defect this exists to close
 *
 * `SwervAdapter.fundVirtualCard` declared the response as `SwervSuccessResponse` — `{ message }`
 * — and then **discarded it entirely**:
 *
 *     await swervClient.request<SwervSuccessResponse>("POST", `/cards/${id}/fund`, { amount });
 *     return await this.getVirtualCard(cardId);
 *
 * So the only thing that could make a funding fail was an HTTP-level throw. A 200 response whose
 * body said `status: "FAILED"`, or `"PENDING"`, was treated as a completed funding: the route
 * incremented `virtual_cards.balance` locally and told the customer their card was funded. The
 * wallet debit had already happened, so a declined funding produced spendable card balance in
 * PulsePay's books that did not exist at the issuer.
 *
 * Swerv confirmed on 2026-09-01 that fund is SYNCHRONOUS: the response carries `COMPLETED` when
 * the funding succeeded and the card balance is already updated on their side. That makes the
 * response authoritative, which is precisely why it has to be read.
 *
 * ## Why three outcomes and not two
 *
 * A boolean would force every non-`COMPLETED` answer into "failed", and "failed" triggers a
 * refund. That is only correct when the money definitely did not move. The refund is the
 * dangerous direction: refunding a funding that Swerv actually applied leaves the card funded at
 * the issuer AND the customer's naira returned, which is PulsePay paying for the customer's
 * dollars. The withdrawal path already draws exactly this distinction — `isIndeterminate` in
 * `cards/withdrawal.ts` retains the hold rather than releasing it — and this mirrors it.
 *
 * So:
 *
 *   · `settled`       — Swerv said COMPLETED. Credit the card, keep the debit.
 *   · `failed`        — Swerv named a terminal failure. The money did not move: refund.
 *   · `indeterminate` — anything else, including a missing status. The money MAY have moved:
 *                       keep the debit, do not credit locally, flag it, and let the webhook
 *                       reconcile. Never refund on this.
 *
 * ## Why an absent status is indeterminate rather than success
 *
 * This is the one place this module changes behaviour for a response that is not obviously
 * broken, so it is worth being explicit.
 *
 * `SwervClient.request` returns `undefined` for an empty 200, which is legitimate for Swerv's
 * message-only endpoints (freeze, unfreeze, terminate). Fund is not one of those — Swerv have
 * now stated it returns a transaction with a status — so an empty body on fund is an anomaly, not
 * a convention.
 *
 * Reading an anomaly as success is what the old code did, and it is the reading that creates
 * phantom money: PulsePay credits a balance it cannot prove exists at the issuer. Reading it as
 * indeterminate costs a customer a delay and an operator an investigation, and both are
 * recoverable. Phantom card balance is not: it is spent before anybody notices.
 *
 * ## Why `COMPLETED` only, and not the broader SUCCESS mapping
 *
 * `mapSwervTransactionStatus` in `status.ts` maps both `COMPLETED` and `APPROVED` to `SUCCESS`.
 * That mapping is right for recording a webhook event, where the question is "how should this be
 * displayed". It is too broad here, where the question is "may PulsePay create card balance
 * against this". `APPROVED` is not what Swerv named, and an authorisation is not a settlement —
 * so it lands in `indeterminate`, which is safe and visible, rather than being assumed.
 */

import type { SwervTransactionEnvelope } from "./types.js";

/** Swerv's confirmed settled status for a synchronous card funding. */
export const SWERV_FUND_SETTLED_STATUS = "COMPLETED";

/**
 * Statuses that mean the funding definitively did not happen.
 *
 * A closed list, not "everything that is not COMPLETED". Only a status Swerv uses to report a
 * terminal refusal may trigger a refund; anything unrecognised has to stay indeterminate,
 * because a status this code has never seen is not evidence that money stayed put.
 */
export const SWERV_FUND_FAILED_STATUSES: ReadonlySet<string> = new Set([
  "FAILED",
  "DECLINED",
  "REJECTED",
  "CANCELLED",
  "CANCELED",
  "REVERSED",
  "EXPIRED",
]);

export type FundSettlement =
  | {
      kind: "settled";
      /** Swerv's `transaction.id` — the key their webhook echoes. Null when absent. */
      providerTransactionId: string | null;
      /** Secondary reconciliation identifier, for their dashboard and statements. */
      providerReference: string | null;
      /** The status verbatim, for the ledger note and the audit trail. */
      providerStatus: string;
    }
  /**
   * `failed` and `indeterminate` carry the issuer's identifiers too, when it sent them.
   *
   * They used to be dropped on these two branches, and that omission is what made an
   * unresolved funding unresolvable. Swerv answer a `PROCESSING` fund call with a full
   * transaction object — PROVIDER VERIFIED 2026-09-09:
   *
   *     POST /cards/{id}/fund {"amount":500}
   *     → 200 {"message":"Card funding is processing",
   *            "transaction":{"id":"txn_qNCUfMLaQpkuDQt5f5br",
   *                           "reference":"ref_CtwaxBewswESpHeKjby2",
   *                           "status":"PROCESSING", …}}
   *
   * Without that id and reference, reconciliation can only match a later provider
   * transaction by amount and time window — which is a guess, and a guess is not something
   * a refund decision may rest on. With them, verification is deterministic.
   */
  | {
      kind: "failed";
      reason: string;
      providerStatus: string | null;
      providerTransactionId: string | null;
      providerReference: string | null;
    }
  | {
      kind: "indeterminate";
      reason: string;
      providerStatus: string | null;
      providerTransactionId: string | null;
      providerReference: string | null;
    };

function nonEmpty(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * Classify a fund response.
 *
 * Pure, and deliberately tolerant of a malformed envelope: this runs immediately after the
 * customer's wallet has been debited, so throwing here would turn a readable provider answer
 * into an unhandled failure at the worst possible moment.
 */
export function classifyFundResponse(
  envelope: SwervTransactionEnvelope | undefined | null,
): FundSettlement {
  const transaction = envelope?.transaction;
  const rawStatus = nonEmpty(transaction?.status);

  /*
   * Read once, and carried onto every branch below. An identifier is useful precisely when
   * the outcome is NOT settled — that is the case somebody has to come back to later.
   */
  const providerTransactionId = nonEmpty(transaction?.id);
  const providerReference = nonEmpty(transaction?.reference);

  if (!rawStatus) {
    return {
      kind: "indeterminate",
      providerStatus: null,
      providerTransactionId,
      providerReference,
      reason: transaction
        ? "the fund response carried a transaction with no status"
        : "the fund response carried no transaction object",
    };
  }

  const status = rawStatus.toUpperCase();

  if (status === SWERV_FUND_SETTLED_STATUS) {
    return {
      kind: "settled",
      providerTransactionId,
      providerReference,
      providerStatus: status,
    };
  }

  if (SWERV_FUND_FAILED_STATUSES.has(status)) {
    return {
      kind: "failed",
      providerStatus: status,
      providerTransactionId,
      providerReference,
      reason: `the card issuer reported the funding as ${status}`,
    };
  }

  return {
    kind: "indeterminate",
    providerStatus: status,
    providerTransactionId,
    providerReference,
    reason: `the card issuer reported the funding as ${status}, which is not a settled state`,
  };
}

/**
 * The error a non-settled fund response becomes.
 *
 * A class rather than a bare `Error` so the route can tell a definite refusal (refund) from an
 * unknown outcome (do not refund) without matching on message text — which is how the
 * indeterminate case would eventually get refunded by accident.
 */
export class SwervFundNotSettledError extends Error {
  readonly settlement: Extract<FundSettlement, { kind: "failed" | "indeterminate" }>;

  constructor(settlement: Extract<FundSettlement, { kind: "failed" | "indeterminate" }>) {
    super(`Swerv card funding not settled: ${settlement.reason}`);
    this.name = "SwervFundNotSettledError";
    this.settlement = settlement;
  }

  /** True when the money definitely did not move, so a refund is correct. */
  get isDefiniteFailure(): boolean {
    return this.settlement.kind === "failed";
  }
}

/**
 * Whether an error means "the funding definitely did not happen".
 *
 * Only a classified terminal status qualifies. Every other failure — a timeout, a socket reset,
 * a 5xx, a DNS failure — leaves the outcome unknown: Swerv may well have applied the funding and
 * failed to tell us. Those must NOT be refunded automatically.
 *
 * This is the inverse of the withdrawal path's `isIndeterminate`, and deliberately so: there,
 * the default for an unrecognised error is to RETAIN the hold; here, the default is to NOT
 * refund. Both default to leaving the money where the provider may have put it.
 */
export function fundingDefinitelyFailed(err: unknown): boolean {
  return err instanceof SwervFundNotSettledError && err.isDefiniteFailure;
}

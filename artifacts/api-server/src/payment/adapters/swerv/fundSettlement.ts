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


/* ─────────────────────────────────────────────────────────────────────────────
 * Confirming a PROCESSING funding against the issuer's own card ledger
 * ────────────────────────────────────────────────────────────────────────────*/

/**
 * The defect this half exists to close: **a funding never reported success.**
 *
 * Everything above is about reading ONE response. It is right, and it has an operational
 * consequence nobody wrote down: `COMPLETED` is not what the fund call actually returns.
 * PROVIDER VERIFIED 2026-09-09, and quoted verbatim in `FundSettlement` above —
 * `POST /cards/{id}/fund` answers `{"message":"Card funding is processing", …
 * "status":"PROCESSING"}`, for BOTH currencies, and *then* the balance moves within seconds.
 *
 * So `classifyFundResponse` returned `indeterminate` on every top-up, the route took its 202
 * branch on every top-up, and the customer was told "we are still confirming this" on every
 * top-up — including the overwhelming majority that had already succeeded. The plain-success
 * branch, the funded email and the receipt were dead code in production. A customer of this
 * platform had literally never seen a card funding confirmed.
 *
 * ## Why the fix is NOT to add PROCESSING to the settled set
 *
 * That is the obvious one-line change and it would reintroduce the exact defect this module was
 * written to stop. `settled` authorises the route to create card balance in PulsePay's books.
 * `PROCESSING` is the issuer saying "I have not decided yet" — crediting on it means crediting a
 * funding that may still fail, which is phantom money, spendable before anybody notices. The
 * header above spends four paragraphs on why an unproven status may not create balance, and
 * that reasoning does not stop being true because the unproven status turns out to be the
 * common one.
 *
 * ## What is done instead: prove it, then settle
 *
 * A `PROCESSING` response carries `transaction.id` and `transaction.reference`. Those make the
 * funding **findable** in the issuer's own card ledger (`GET /cards/{id}/transactions`), which
 * is the same evidence `cards/fundingReconciler.ts` already relies on to settle these rows two
 * minutes later. This moves that read forward to while the customer is still watching:
 *
 *   · Find a ledger record whose id or reference matches the one the fund call returned.
 *   · If its status is terminal-success, the funding is PROVEN and settles — with the
 *     confirmed status recorded, not the `PROCESSING` we were originally handed.
 *   · Anything else stays indeterminate and takes the 202 path exactly as before.
 *
 * The safety property is unchanged: PulsePay still only creates card balance against a status
 * the issuer has committed to. It is simply obtained from a second read rather than assumed
 * from the first.
 *
 * ## Two rules that make this safe rather than merely convenient
 *
 * **1. An identifier match is mandatory.** Never amount-and-time. Two ₦1,000 top-ups a minute
 * apart are indistinguishable by amount, and matching one against the other's ledger row would
 * settle a funding that had not happened using the evidence of one that had. This is the same
 * rule `decideFundingAction` enforces with `matchedOnProviderIdentifier`, for the same reason.
 * No identifier in the fund response ⇒ no confirmation attempt at all.
 *
 * **2. A confirmation may only ever turn indeterminate into SUCCESS — never into failure.**
 * Seeing `DECLINED` in the ledger looks like grounds to refund, and it is not: refunding is the
 * dangerous direction, and a refund decision belongs to the reconciler, which has a grace
 * period, a retry budget and — for `FLAG_FOR_REFUND` — a human. So a refusal found here is
 * reported as "not confirmed" and left to that path. This function can move money in one
 * direction only, and that direction is the one where the issuer has already been paid.
 */

/**
 * Ledger statuses that PROVE a funding applied.
 *
 * Wider than `SWERV_FUND_SETTLED_STATUS` by exactly two members, and the difference is the
 * question being asked, not a relaxation of the standard:
 *
 *   · `SWERV_FUND_SETTLED_STATUS` answers "may I credit on the strength of this fund
 *     response alone?" — one value, because the response is a single unverified claim.
 *   · This set answers "does the issuer's settled ledger show this funding as done?" — where
 *     the record has already been located by identifier, and the vocabulary is the issuer's
 *     own for a finished transaction.
 *
 * These are the same three values `classifyProviderFundingRecord` in `cards/fundingVerdict.ts`
 * treats as SUCCESS when the reconciler reads this identical ledger. Deliberately identical:
 * the in-request confirmation and the two-minute sweep must not be able to disagree about
 * whether the same record means the same thing.
 */
export const SWERV_FUND_LEDGER_CONFIRMED_STATUSES: ReadonlySet<string> = new Set([
  "COMPLETED",
  "SUCCESS",
  "APPROVED",
]);

/** The outcome of looking for a funding in the issuer's card ledger. */
export type LedgerConfirmation =
  | {
      kind: "confirmed";
      /** The status the LEDGER reported — the proof — not the `PROCESSING` we started from. */
      providerStatus: string;
    }
  | {
      kind: "not-confirmed";
      /** Why, in words fit for a log line and an audit trail. */
      reason: string;
    };

/** A ledger row, reduced to the fields this decision may rest on. */
export interface LedgerRecord {
  id?: string | null;
  reference?: string | null;
  status?: string | null;
}

/**
 * Look for a funding in a page of the issuer's card ledger.
 *
 * Pure, so the rules above are testable without a provider: the caller does the I/O and hands
 * over what it found, exactly as `classifyProviderFundingRecord` is arranged.
 *
 * `identifiers` are the values the fund response returned. An empty list is not an error and
 * not a failure — it is a case where no honest answer is available, and it is reported as such.
 */
export function confirmFundingInLedger(
  records: readonly LedgerRecord[],
  identifiers: readonly (string | null | undefined)[],
): LedgerConfirmation {
  const keys = identifiers.filter((v): v is string => typeof v === "string" && v.trim() !== "");
  if (keys.length === 0) {
    return {
      kind: "not-confirmed",
      reason: "the funding response carried no identifier, so its ledger record cannot be located",
    };
  }

  const match = records.find((r) => {
    /*
     * Both fields, because the two sides of this comparison are minted independently. The fund
     * response's `transaction.id` is a `txn_…` and its `reference` a `ref_…`; a ledger row may
     * be keyed by either. `swervWebhook`'s dedupe was broken for months by checking only one of
     * the pair — see its `dedupeKeys` note — and this is the same trap.
     */
    const candidates = [r?.id, r?.reference]
      .filter((v): v is string => typeof v === "string" && v.trim() !== "")
      .map((v) => v.trim());
    return candidates.some((c) => keys.includes(c));
  });

  if (!match) {
    return {
      kind: "not-confirmed",
      reason: `no ledger record matches ${keys.join(" or ")} yet`,
    };
  }

  const status = String(match.status ?? "").trim().toUpperCase();
  if (status === "") {
    return { kind: "not-confirmed", reason: "the matching ledger record carried no status" };
  }
  if (SWERV_FUND_LEDGER_CONFIRMED_STATUSES.has(status)) {
    return { kind: "confirmed", providerStatus: status };
  }

  /*
   * Includes DECLINED, FAILED and REVERSED. Rule 2: a refusal seen here is NOT converted into a
   * definite failure, because that would authorise an automatic refund from inside a request.
   * It is named in the reason so the 202's reconciliation row records what was seen, and the
   * refund decision stays with the reconciler and its human.
   */
  return {
    kind: "not-confirmed",
    reason: `the matching ledger record reports ${status}, which is not a confirmed settlement`,
  };
}

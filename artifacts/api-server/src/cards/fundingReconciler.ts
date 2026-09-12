/**
 * Resolve card fundings whose outcome the issuer never stated.
 *
 * The decision rules live in `cards/fundingVerdict.ts`, which imports no database and is where
 * they are tested. This module is the I/O and the state machine: claim a due row, ask the
 * issuer, apply the decision, record everything.
 *
 * ## The one financial action it takes, and the one it refuses
 *
 * On deterministic evidence that a funding did not happen, it moves the row to
 * `REFUND_REQUIRED` and raises a critical alert. **It does not credit the wallet.** Returning
 * money stays with `approveTransferRefund`-style human approval, for the reason this codebase
 * gives in several places: crediting on a provider's word is how a double refund happens, and
 * this row exists precisely because the provider's word was unclear.
 *
 * It never acts on `PROCESSING`, `NETWORK_ERROR` or `UNKNOWN`. Those are asked again, and
 * escalated to a person when they outlive the SLA.
 *
 * ## Idempotent, restart-safe, concurrency-safe
 *
 * All three come from the same mechanism: the row is the state, and every transition is a
 * conditional UPDATE guarded on the state it expects. A crash mid-sweep loses nothing but a
 * lookup; a second worker cannot process a row the first has claimed; and a redelivered
 * funding cannot create a second row for the same issuer transaction id, because a partial
 * unique index forbids it.
 */
import { and, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";

import { cardFundingReconciliation, virtualCards } from "@workspace/db";

import * as cardAdapter from "../card_provider_adapter";
import { db } from "../db";
import { formatMoney } from "../moneyFormat";
import { notifyUser } from "../notifications/notifyUser";
import { matchesExactProviderTransactionId } from "../payment/providerTransactionId";
import { logSecurityEvent } from "../securityTelemetry";
import {
  classifyProviderFundingRecord,
  decideFundingAction,
  type ProviderFundingVerdict,
} from "./fundingVerdict";

/** How long an unresolved funding may go without a verdict before a person is told. */
export const FUNDING_SLA_MINUTES = 60;
/**
 * How old a `NOT_FOUND` must be before absence counts as evidence.
 *
 * Fifteen minutes. Swerv settle a funding in seconds — the probe on 2026-09-09 saw the balance
 * move within four — so fifteen minutes is far beyond any plausible write delay while still
 * being short enough that a customer is not left waiting an hour for a refund decision on
 * money that never left.
 */
export const NOT_FOUND_GRACE_MINUTES = 15;
/** Backoff between attempts, in minutes, by attempt count. Flat after the fifth. */
const BACKOFF_MINUTES = [1, 5, 15, 30, 60];

function nextAttemptDelay(attempts: number): number {
  return BACKOFF_MINUTES[Math.min(attempts, BACKOFF_MINUTES.length - 1)]!;
}

export interface FundingReconcileSummary {
  examined: number;
  settled: number;
  refundRequired: number;
  retried: number;
  escalated: number;
  errors: number;
}

/**
 * Ask the issuer about one funding.
 *
 * Returns the verdict AND whether it was reached by matching the issuer's own identifier —
 * `decideFundingAction` refuses to make a financial decision without that, because two
 * fundings of the same amount minutes apart are indistinguishable by amount and time.
 */
async function verifyWithIssuer(row: {
  cardId: string;
  currency: string;
  provider: string | null;
  providerTransactionId: string | null;
  providerReference: string | null;
}): Promise<{ verdict: ProviderFundingVerdict; matchedOnProviderIdentifier: boolean; error?: string }> {
  const exactProviderTransactionId = row.providerTransactionId?.trim();
  if (!exactProviderTransactionId) {
    /*
     * providerReference is audit evidence only. It can be reused by distinct issuer events, so a
     * reference-only row must remain pending/manual even if issuer history contains that value.
     */
    return { verdict: "UNKNOWN", matchedOnProviderIdentifier: false };
  }

  const currency = row.currency.toUpperCase() === "NGN" ? "NGN" : "USD";
  let history: any[];
  try {
    history = await cardAdapter.getCardTransactions(row.cardId, currency, row.provider);
  } catch (e: any) {
    /*
     * We failed to ask. That is not a statement about the money, and it must never become
     * one — `NETWORK_ERROR` carries no financial authority in `decideFundingAction`.
     */
    return { verdict: "NETWORK_ERROR", matchedOnProviderIdentifier: false, error: e?.message };
  }

  /*
   * The comparison is the whole decision, so it is made in one shared place rather than inline here.
   *
   * `matchesExactProviderTransactionId` reads the adapter's dedicated transaction-id field, which is
   * never filled from a reference, and coerces a numeric or bigint id to its digits before an exact
   * trimmed comparison. Both halves matter and both were wrong in one direction each:
   *
   *   · the previous inline `typeof issuerTransactionId === "string"` made a JSON NUMBER invisible
   *     rather than different. The entry stopped being found, the funding read as provably absent,
   *     and past the grace window `decideFundingAction` turns absence into FLAG_FOR_REFUND — a
   *     naira refund queued for a funding that had actually settled, because of a JSON type;
   *   · reading `entry.id` made the "a reference never enters this decision" claim untrue, because
   *     the Swerv DTO sets `id` to `t.id ?? t.reference ?? ""`.
   *
   * Everything else is unchanged and deliberately so: no amount, no time window, no `provider_ref`,
   * no reference, and an absent id on either side is never a match.
   */
  const match = history.find((transaction) =>
    matchesExactProviderTransactionId(transaction, exactProviderTransactionId),
  );
  /*
   * Exact transaction id found, or provably absent from this card's issuer history. A reference,
   * providerRef, amount, or time window never enters this decision.
   */
  return {
    verdict: match ? classifyProviderFundingRecord(match) : "NOT_FOUND",
    matchedOnProviderIdentifier: true,
  };
}

/**
 * One pass over the fundings that are due.
 *
 * `force` examines rows that are not yet due, for an operator who wants an answer now.
 */
export async function reconcileIndeterminateFundings(
  options: { force?: boolean; limit?: number } = {},
): Promise<FundingReconcileSummary> {
  const summary: FundingReconcileSummary = {
    examined: 0,
    settled: 0,
    refundRequired: 0,
    retried: 0,
    escalated: 0,
    errors: 0,
  };

  const due = await db
    .select()
    .from(cardFundingReconciliation)
    .where(
      and(
        inArray(cardFundingReconciliation.status, [...SWEEPABLE_STATUSES]),
        /*
         * CUSTOMER FUNDINGS ONLY.
         *
         * Every verdict below is a statement about a customer's naira: SETTLE_SUCCESS tells them
         * their top-up landed, FLAG_FOR_REFUND asks a person to give their money back. An
         * administrator's card refund has no naira leg and no customer waiting on it, so those
         * verdicts do not apply to it — announcing "your card has been funded" for a refund the
         * customer never asked for, or raising a refund decision on a wallet that was never
         * debited, would both be wrong in the direction that moves money.
         *
         * Refund rows are still recorded and still reviewable (the admin panel reads the same
         * table); they are simply resolved by a human against issuer evidence rather than swept.
         *
         * This predicate is the second of two guards, and deliberately not the only one. It is
         * only true of code that is deployed, and during a rolling deploy the PREVIOUS sweep — no
         * `operation_kind` filter at all — is still running. A refund row is therefore also born
         * in a status no sweep's `IN (...)` list selects; see `initialReconciliationStatus`.
         */
        eq(cardFundingReconciliation.operationKind, "CUSTOMER_FUNDING"),
        options.force ? sql`true` : lte(cardFundingReconciliation.nextAttemptAt, new Date()),
      ),
    )
    .orderBy(cardFundingReconciliation.nextAttemptAt)
    .limit(options.limit ?? 50);

  for (const row of due) {
    summary.examined += 1;
    try {
      /*
       * Claim the row before asking the provider. The guard is the attempt counter it was read
       * with, so a second worker that read the same row loses the update and skips it — no
       * advisory lock, no read-then-write window.
       */
      const [claimed] = await db
        .update(cardFundingReconciliation)
        .set({
          attempts: row.attempts + 1,
          lastCheckedAt: new Date(),
          nextAttemptAt: sql`now() + (${nextAttemptDelay(row.attempts + 1)} || ' minutes')::interval`,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(cardFundingReconciliation.id, row.id),
            eq(cardFundingReconciliation.attempts, row.attempts),
          ),
        )
        .returning({ id: cardFundingReconciliation.id });
      if (!claimed) continue;

      const { verdict, matchedOnProviderIdentifier, error } = await verifyWithIssuer({
        cardId: row.cardId,
        currency: row.currency,
        provider: row.provider,
        providerTransactionId: row.providerTransactionId,
        providerReference: row.providerReference,
      });

      const ageMinutes = (Date.now() - new Date(row.createdAt).getTime()) / 60000;
      const decision = decideFundingAction({
        verdict,
        ageMinutes,
        slaMinutes: FUNDING_SLA_MINUTES,
        notFoundGraceMinutes: NOT_FOUND_GRACE_MINUTES,
        matchedOnProviderIdentifier,
      });

      const common = {
        providerVerdict: verdict,
        verdictReason: decision.reason,
        lastError: error ?? null,
        updatedAt: new Date(),
      };

      if (decision.action === "SETTLE_SUCCESS") {
        /*
         * The issuer applied it. Our record settles — and deliberately does NOT write a
         * balance: the issuer's figure is authoritative and arrives via `card.updated` /
         * `card.transaction.card_balance`. Incrementing here is exactly the double count that
         * `swervWebhook` was fixed to stop doing.
         */
        await db
          .update(cardFundingReconciliation)
          .set({ ...common, status: "SETTLED_SUCCESS", resolvedAt: new Date(), resolvedBy: "SYSTEM" })
          .where(eq(cardFundingReconciliation.id, row.id));
        summary.settled += 1;
        console.log(`[CardFundRecon] ${row.id} settled: the issuer confirms the funding applied`);

        /*
         * ── And TELL THE CUSTOMER, which nothing did ──────────────────────────
         *
         * The dialog that closed this customer's funding says, in as many words, "you will
         * receive a notification when it completes". Nothing sent one. Not this branch, which
         * flipped a row and moved on; not the settlement webhook, whose notice is gated to
         * `type === "DEBIT"` because a CREDIT is "a funding announced by the funding path"; and
         * not the funding path, whose announcement lives on a success branch that PROCESSING
         * made unreachable. Three places each correctly assumed one of the other two.
         *
         * So the customer's last word on their own money was "we are still confirming this",
         * for ever — even though the balance had been correct for minutes. That is the half of
         * this defect a success response does not fix: it fixes the fundings that confirm inside
         * the request, and these are precisely the ones that did not.
         *
         * Sent from HERE rather than from the webhook, and only on this transition:
         *
         *   · The row's status transition is the reliable once-only event. PENDING →
         *     SETTLED_SUCCESS happens exactly once per funding, under the attempt-counter CAS
         *     that claimed the row, so a redelivered webhook or an overlapping sweep cannot
         *     produce a second notice. `dedupeKey` then makes that guarantee explicit rather
         *     than incidental.
         *   · The webhook's DEBIT gate stays exactly as it is. Widening it to CREDIT would
         *     announce this same funding a second time, and "your card has been funded" twice
         *     for one top-up reads as being charged twice — the alarm those alerts exist to
         *     raise honestly.
         *
         * NAIRA, not the card currency. This figure has to be recognisable against the debit the
         * customer actually saw leave their wallet; `row.amount` is the card-side figure, which
         * on a USD card is dollars and matches nothing they were shown. `formatMoney` for the
         * same reason the critical alert on this path was corrected to use it.
         *
         * No balance is quoted. This branch deliberately writes no balance — the issuer's figure
         * is authoritative and arrives on its own webhook — so quoting one here would be
         * asserting a number this code has not proven, which is how the receipt would come to
         * disagree with the card.
         *
         * `void`: a notification queue must never be able to fail a settled reconciliation or
         * send this row back round the loop.
         */
        void notifyUser({
          userId: row.userId,
          title: "Card funded",
          body:
            `${formatMoney(row.amountNgn, "NGN")} has landed on your card. ` +
            `Your balance is up to date.`,
          type: "success",
          channelId: "transactions",
          data: { url: "/cards" },
          dedupeKey: `card-funding-settled:${row.id}`,
        });
        continue;
      }

      if (decision.action === "FLAG_FOR_REFUND") {
        await db
          .update(cardFundingReconciliation)
          .set({ ...common, status: "REFUND_REQUIRED" })
          .where(eq(cardFundingReconciliation.id, row.id));
        summary.refundRequired += 1;
        /*
         * A person is told, and the money stays where it is until one approves. The event
         * carries the naira figure and the evidence, so the decision does not require a
         * database session to make.
         */
        logSecurityEvent("card_funding_refund_required", {
          userId: row.userId,
          severity: "critical",
          endpoint: "cards/fundingReconciler",
          details:
            `Card ${row.cardId}: ₦${row.amountNgn} was debited for ${row.amount} ${row.currency} and ` +
            `${decision.reason}. The wallet has NOT been credited — this needs an approved refund. ` +
            `Reconciliation row ${row.id}; wallet transaction ${row.walletTransactionId ?? "unknown"}.`,
        }).catch(() => {});
        console.error(`[CardFundRecon] ${row.id} REFUND REQUIRED: ${decision.reason}`);
        continue;
      }

      if (decision.action === "ESCALATE") {
        const alreadyBreached = row.slaBreachedAt !== null;
        await db
          .update(cardFundingReconciliation)
          .set({
            ...common,
            status: "NEEDS_REVIEW",
            slaBreachedAt: row.slaBreachedAt ?? new Date(),
          })
          .where(eq(cardFundingReconciliation.id, row.id));
        summary.escalated += 1;
        // Alarm once per row, when the SLA is first breached — not on every later pass.
        if (!alreadyBreached) {
          logSecurityEvent("card_funding_reconciliation_sla_breached", {
            userId: row.userId,
            severity: "high",
            endpoint: "cards/fundingReconciler",
            details:
              `Card ${row.cardId}: ₦${row.amountNgn} for ${row.amount} ${row.currency} has been ` +
              `unresolved for ${Math.floor(ageMinutes)} minutes. Issuer verdict: ${verdict}. ` +
              `${decision.reason}. No money has been moved.`,
          }).catch(() => {});
          console.error(`[CardFundRecon] ${row.id} SLA breached: ${decision.reason}`);
        }
        continue;
      }

      await db
        .update(cardFundingReconciliation)
        .set({ ...common, status: "PENDING" })
        .where(eq(cardFundingReconciliation.id, row.id));
      summary.retried += 1;
    } catch (e: any) {
      summary.errors += 1;
      console.error(`[CardFundRecon] error on row ${row.id}:`, e?.message);
    }
  }

  if (summary.examined > 0) {
    console.log(
      `[CardFundRecon] examined ${summary.examined}: settled ${summary.settled}, ` +
        `refund required ${summary.refundRequired}, retried ${summary.retried}, ` +
        `escalated ${summary.escalated}, errors ${summary.errors}.`,
    );
  }
  return summary;
}

/** The two kinds of unresolved issuer credit this queue holds. See `operationKind` on the table. */
export type CardReconciliationOperationKind = "CUSTOMER_FUNDING" | "CARD_REFUND";

/**
 * The status a row is BORN in, decided by what kind of credit it is.
 *
 * ## Why a refund does not start as PENDING
 *
 * Excluding refunds from the sweep by `operation_kind` is correct but not sufficient, because it is
 * only true of code that has been deployed. During a rolling deploy an OLD instance is still
 * serving, and its sweep is the previous one: `status IN ('PENDING','NEEDS_REVIEW')`, no
 * `operation_kind` predicate, and a `provider_reference` match still accepted. A refund row is due
 * sixty seconds after it is created — comfortably inside the drain window — so that old sweep could
 * pick one up and reach a customer-funding verdict on it: push "your card has been funded" for a
 * refund the customer never asked for (with a null naira amount in the copy), or set
 * REFUND_REQUIRED for naira nobody ever debited.
 *
 * `MANUAL_REVIEW` makes that structurally impossible instead of merely unlikely: no sweep, old or
 * new, selects a status outside its `IN (...)` list, so there is no version of this code that can
 * claim the row. It is not `NEEDS_REVIEW`, which the sweep DOES select and which means "this
 * outlived its SLA"; this row has no SLA to outlive, because it was never going to be resolved by a
 * machine. The admin reconciliation screen reads the table without a status filter, so these rows
 * are still surfaced for review — see docs/releasing.md §4a for how one is closed.
 */
export const MANUAL_REVIEW_STATUS = "MANUAL_REVIEW";

/** Statuses any sweep may claim. A row born outside this set is a row only a person resolves. */
export const SWEEPABLE_STATUSES = ["PENDING", "NEEDS_REVIEW"] as const;

export function initialReconciliationStatus(
  operationKind: CardReconciliationOperationKind,
): string {
  return operationKind === "CARD_REFUND" ? MANUAL_REVIEW_STATUS : "PENDING";
}

/**
 * Record an issuer credit whose outcome the issuer did not state, or did not identify.
 *
 * Called from the funding route's indeterminate and no-transaction-id branches, and from the
 * admin card refund when the issuer reports settlement without a transaction id.
 *
 * ## Throwing, and the two callers that need opposite answers
 *
 * With no `executor`, this never throws. That is the route's requirement: it runs immediately
 * after a wallet debit, and a failure to write a reconciliation row must not turn a recorded
 * debit into an unhandled error. A lost queue entry is still surfaced by the drift detector;
 * losing the customer's response would be worse.
 *
 * With an `executor` — a caller's transaction, or `db` itself — errors PROPAGATE.
 * `cards/cardRefund.ts` passes one precisely because it wants to know that the evidence did not
 * persist, so it can raise a critical alert carrying the whole receipt instead of leaving a settled
 * refund invisible.
 *
 * ## A null return means NOT RECORDED, and a caller must treat it as a failure
 *
 * The insert is `onConflictDoNothing()`, so it can complete without producing a row: another writer
 * already holds this issuer transaction id. That is benign for the funding route, whose row already
 * exists. It is not benign for a caller whose row is the only durable evidence of a settled credit —
 * `cardRefund` therefore alarms on `null` exactly as it does on a throw, so a silently dropped row
 * can never be invisible.
 */
export async function recordIndeterminateFunding(
  input: {
    cardId: string;
    userId: string;
    provider: string | null;
    amount: number;
    currency: string;
    /** Null when there is no naira leg at all — an admin card refund crosses no currency. */
    amountNgn: number | null;
    walletTransactionId: number | null;
    providerTransactionId: string | null;
    providerReference: string | null;
    providerStatusAtCall: string | null;
    reasonAtCall: string;
    /** Defaults to a customer top-up, which is what every pre-existing caller records. */
    operationKind?: CardReconciliationOperationKind;
    /** The ledger observation written alongside this row, so resolution reads the link. */
    observationCardTransactionId?: number | null;
    /** For a refund, the original charge that stays claimed and must never be retried. */
    sourceCardTransactionId?: number | null;
    requestedBy?: string | null;
    /** FX spread earned but not booked, because identity was never established. */
    pendingFxSpreadNgn?: number | null;
  },
  executor?: any,
): Promise<{ id: number } | null> {
  const operationKind = input.operationKind ?? "CUSTOMER_FUNDING";

  const insert = async (exec: any): Promise<{ id: number } | null> => {
    const [row] = await exec
      .insert(cardFundingReconciliation)
      .values({
        cardId: input.cardId,
        userId: input.userId,
        provider: input.provider,
        operationKind,
        /*
         * The status comes from the KIND, here, rather than from a caller passing one. A refund is
         * born outside every sweep's selectable set — including the previous release's, which is
         * still running during a rolling deploy. See `initialReconciliationStatus`.
         */
        status: initialReconciliationStatus(operationKind),
        amount: String(input.amount),
        currency: input.currency,
        amountNgn: input.amountNgn == null ? null : String(input.amountNgn),
        walletTransactionId: input.walletTransactionId,
        observationCardTransactionId: input.observationCardTransactionId ?? null,
        sourceCardTransactionId: input.sourceCardTransactionId ?? null,
        requestedBy: input.requestedBy ?? null,
        pendingFxSpreadNgn:
          input.pendingFxSpreadNgn == null ? null : String(input.pendingFxSpreadNgn),
        providerTransactionId: input.providerTransactionId,
        providerReference: input.providerReference,
        providerStatusAtCall: input.providerStatusAtCall,
        reasonAtCall: input.reasonAtCall,
        /*
         * Due almost immediately. The issuer settles in seconds, so the first check should
         * happen while the customer is still looking at the screen.
         */
        nextAttemptAt: new Date(Date.now() + 60_000),
      })
      .onConflictDoNothing()
      .returning({ id: cardFundingReconciliation.id });
    return row ?? null;
  };

  /* Inside a caller's transaction the caller owns the failure. See the docblock. */
  if (executor) return insert(executor);

  try {
    return await insert(db);
  } catch (e: any) {
    console.error(`[CardFundRecon] could not record indeterminate funding for ${input.cardId}:`, e?.message);
    return null;
  }
}

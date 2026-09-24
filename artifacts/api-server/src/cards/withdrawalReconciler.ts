import { and, asc, eq, inArray, lt, or } from "drizzle-orm";

import { db } from "../db";
import { cardWithdrawals } from "@workspace/db";
import * as cardAdapter from "../card_provider_adapter";
import { analyseLedgerForWithdrawal, settlementAmountVerdict } from "./issuerLedgerMatch";
import { SETTLEABLE_STATUSES, confirmWithdrawal, failWithdrawal } from "./withdrawal";

export const RECONCILE_PENDING_AFTER_MINUTES = 10;

const SETTLED = new Set(["SUCCESS"]);
const REFUSED = new Set(["DECLINED", "FAILED", "REVERSED"]);

export interface ReconcileOutcome {
  examined: number;
  confirmed: number;
  released: number;
  stillPending: number;
  unmatchable: number;
  notFound: number;
  errors: number;
}

export async function reconcileUnsettledWithdrawals(opts?: {
  olderThanMinutes?: number;
  limit?: number;
}): Promise<ReconcileOutcome> {
  const olderThan = opts?.olderThanMinutes ?? RECONCILE_PENDING_AFTER_MINUTES;
  const limit = opts?.limit ?? 50;
  const cutoff = new Date(Date.now() - olderThan * 60_000);

  const out: ReconcileOutcome = {
    examined: 0,
    confirmed: 0,
    released: 0,
    stillPending: 0,
    unmatchable: 0,
    notFound: 0,
    errors: 0,
  };

  const rows = await db
    .select({
      id: cardWithdrawals.id,
      cardId: cardWithdrawals.cardId,
      status: cardWithdrawals.status,
      amount: cardWithdrawals.amount,
      currency: cardWithdrawals.currency,
      providerTransactionId: cardWithdrawals.providerTransactionId,
      providerAuthReference: cardWithdrawals.providerAuthReference,
      provider: cardWithdrawals.provider,
      createdAt: cardWithdrawals.createdAt,
    })
    .from(cardWithdrawals)
    .where(
      and(
        inArray(cardWithdrawals.status, [...SETTLEABLE_STATUSES]),
        or(
          eq(cardWithdrawals.status, "NEEDS_REVIEW"),
          lt(cardWithdrawals.createdAt, cutoff),
        ),
      ),
    )
    .orderBy(asc(cardWithdrawals.createdAt))
    .limit(limit);

  for (const row of rows) {
    out.examined += 1;

    const currency = ((row.currency ?? "USD").toUpperCase() === "NGN" ? "NGN" : "USD") as
      | "USD"
      | "NGN";

    let ledger: Array<{
      id?: string;
      status?: string;
      amount?: number;
      category?: string | null;
      date?: string;
    }> = [];
    try {
      ledger = await cardAdapter.getCardTransactions(row.cardId, currency, row.provider ?? null);
    } catch (err) {
      out.errors += 1;
      console.error(
        `[CardWithdrawRecon] could not read the issuer ledger for card ${row.cardId} ` +
          `(withdrawal ${row.id}): ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }

    const analysis = analyseLedgerForWithdrawal(
      { ...row, providerReference: row.providerAuthReference },
      ledger,
    );

    if (analysis.ambiguous) {
      out.unmatchable += 1;
      console.error(
        `[CardWithdrawRecon] withdrawal ${row.id} on card ${row.cardId} has no ` +
          `provider_transaction_id and ${analysis.candidates.length} withdrawal-category entries in the ` +
          `issuer ledger match its amount. Refusing to guess which settled it — needs a human.`,
      );
      continue;
    }

    const match = analysis.match;
    const matchedBy = analysis.matchedBy;

    if (!match) {
      out.notFound += 1;
      console.warn(
        `[CardWithdrawRecon] withdrawal ${row.id}: ` +
          (row.providerTransactionId
            ? `issuer transaction ${row.providerTransactionId} is not in the last page of card ` +
              `${row.cardId}'s ledger.`
            : `no provider_transaction_id, and no withdrawal-category entry in card ${row.cardId}'s ` +
              `ledger matches ${row.amount} ${row.currency}.`) +
          ` Leaving it as ${row.status}.`,
      );
      continue;
    }

    const status = String(match.status ?? "").toUpperCase();

    if (SETTLED.has(status)) {
      const verdict = settlementAmountVerdict({
        expected: parseFloat(String(row.amount)),
        reported: Number(match.amount),
      });
      if (!verdict.consistent) {
        out.errors += 1;
        console.error(
          `[CardWithdrawRecon] withdrawal ${row.id}: issuer reports a settled amount of ` +
            `${verdict.reported} but only ${verdict.expected} left the card. Not crediting.`,
        );
        continue;
      }

      const res = await confirmWithdrawal({
        withdrawalId: row.id,
        providerRef: row.providerTransactionId ?? match.id ?? null,
        providerSettledAmount: verdict.reported,
      });
      if (res.ok && !res.alreadyConfirmed) {
        out.confirmed += 1;
        console.log(
          `[CardWithdrawRecon] withdrawal ${row.id} confirmed from the issuer ledger — ` +
            `credited ₦${res.amountNgn ?? "?"}. It was ${row.status}; the webhook never settled it. ` +
            `Matched by ${matchedBy === "id" ? "provider transaction id" : "withdrawal category and amount"}.`,
        );
      }
      continue;
    }

    if (REFUSED.has(status)) {
      const ok = await failWithdrawal({
        withdrawalId: row.id,
        reason: `Issuer ledger reports ${status}`,
      });
      if (ok) {
        out.released += 1;
        console.log(
          `[CardWithdrawRecon] withdrawal ${row.id} released — the issuer ledger reports ` +
            `${status}, so the hold went back on card ${row.cardId}.`,
        );
      }
      continue;
    }

    out.stillPending += 1;
  }

  if (out.examined > 0) {
    console.log(
      `[CardWithdrawRecon] examined ${out.examined}: confirmed ${out.confirmed}, ` +
        `released ${out.released}, still pending ${out.stillPending}, ` +
        `unmatchable ${out.unmatchable}, not found ${out.notFound}, errors ${out.errors}.`,
    );
  }
  return out;
}

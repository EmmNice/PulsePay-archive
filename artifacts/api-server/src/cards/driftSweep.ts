/**
 * The CARD_BALANCE_DRIFT sweep — gather three balances per card, compare, record, alarm.
 *
 * The comparison itself lives in `cards/balanceDrift.ts`, which imports no database and is
 * where the rules are tested. This module is the I/O: which cards, which queries, and what a
 * finding turns into.
 *
 * ## What it will not do
 *
 * It writes no balance, moves no money, and resolves nothing. On a disagreement it records the
 * three figures exactly as observed and raises one alert. That restraint is the point — the
 * incident this exists for was caused by an automatic write that "corrected" a balance, and a
 * detector allowed to correct would be the same mistake wearing a different hat.
 */
import { and, eq, isNotNull, isNull, ne, sql } from "drizzle-orm";

import { cardBalanceDrift, cardTransactions, cardWithdrawals, virtualCards } from "@workspace/db";

import * as cardAdapter from "../card_provider_adapter";
import { db } from "../db";
import { executeRows } from "../db";
import { logSecurityEvent } from "../securityTelemetry";
import { classifyCardBalanceDrift, type CardBalanceSnapshot } from "./balanceDrift";

export interface DriftSweepSummary {
  examined: number;
  agreed: number;
  inFlight: number;
  providerUnreadable: number;
  drifted: number;
  errors: number;
}

/**
 * The card ledger figure: settled `CREDIT` minus settled `DEBIT`.
 *
 * `FEE` and `REVERSAL` are excluded, and `cards/balanceDrift.ts` documents why at length —
 * briefly: fee rows in this schema do not record which side funded them, and reversal rows
 * return money to the wallet rather than to the card. Including either manufactures drift on
 * every card that has ever paid a fee.
 */
/**
 * What this card's own movement history implies, in the card's currency.
 *
 * ## `reversed_at IS NULL` is load-bearing
 *
 * A REVERSED row is no longer part of the history, and that clause was missing — which made the
 * reversal machinery and this detector disagree about the same ledger. `computeUnbackedRefund`
 * excludes rows carrying `reversed_at`; this query counted them.
 *
 * So on 2026-09-10 the approved ₦2,998 reversal stamped rows 28–32, bringing the naira card's
 * real position to ₦1 stored against ₦1 at the issuer, and this sweep went on reporting a ₦2,998
 * discrepancy for a card that no longer had one. A detector that keeps reporting a resolved
 * incident is worse than one that misses it: operators learn to close its findings unread.
 *
 * ## Exported for its own test
 *
 * The alternative was reaching it through `sweepCardBalanceDrift`, which reads every
 * provider-backed card from the issuer — so testing one SQL clause would have meant standing up a
 * provider mock. This clause decides whether an approved reversal actually closes a finding, so
 * it gets a direct test: `__tests__/driftSweepLedger.db.test.ts`.
 */
export async function ledgerFigures(cardId: string): Promise<{
  ledgerBalance: number;
  feeTotal: number;
  ids: number[];
}> {
  const rows = await executeRows<{
    ledger: string | null;
    fees: string | null;
    ids: number[] | null;
  }>(sql`
    SELECT
      COALESCE(SUM(CASE WHEN type = 'CREDIT' THEN amount
                        WHEN type = 'DEBIT'  THEN -amount
                        ELSE 0 END), 0)                                  AS ledger,
      COALESCE(SUM(CASE WHEN type = 'FEE' THEN amount ELSE 0 END), 0)     AS fees,
      COALESCE(ARRAY_AGG(id ORDER BY id DESC) FILTER (WHERE type <> 'FEE'), '{}') AS ids
    FROM card_transactions
    WHERE card_id = ${cardId} AND status = 'SUCCESS'
      AND reversed_at IS NULL
  `);
  const row = rows[0];
  return {
    ledgerBalance: Number(row?.ledger ?? 0),
    feeTotal: Number(row?.fees ?? 0),
    ids: (row?.ids ?? []).slice(0, 25),
  };
}

/** Card-currency total of withdrawals we have authorised and the issuer has not settled. */
async function pendingWithdrawalTotal(cardId: string): Promise<number> {
  const rows = await executeRows<{ total: string | null }>(sql`
    SELECT COALESCE(SUM(amount), 0) AS total
    FROM card_withdrawals
    WHERE card_id = ${cardId} AND status = 'PENDING'
  `);
  return Number(rows[0]?.total ?? 0);
}

/**
 * Record a finding, or re-observe an existing one.
 *
 * The unique partial index on `(card_id) WHERE status = 'OPEN'` is what makes this safe under
 * an overlapping sweep: `ON CONFLICT` updates the observation rather than inserting a second
 * incident. `first_detected_at` is therefore never moved — the age of a drift is part of how
 * serious it is.
 */
async function recordDrift(args: {
  card: { cardId: string; userId: string; provider: string | null; currency: string | null; statusSyncedAt: Date | null };
  snapshot: CardBalanceSnapshot;
  verdict: Extract<ReturnType<typeof classifyCardBalanceDrift>, { drifted: true }>;
  relatedIds: number[];
}): Promise<{ isNew: boolean }> {
  const { card, snapshot, verdict, relatedIds } = args;
  const inserted = await db
    .insert(cardBalanceDrift)
    .values({
      cardId: card.cardId,
      userId: card.userId,
      provider: card.provider,
      currency: snapshot.currency,
      kinds: verdict.kinds.join(","),
      severity: verdict.severity,
      providerBalance: snapshot.providerBalance === null ? null : String(snapshot.providerBalance),
      storedBalance: String(snapshot.storedBalance),
      ledgerBalance: String(snapshot.ledgerBalance),
      pendingAmount: String(snapshot.pendingWithdrawalAmount),
      feeTotal: String(snapshot.feeTotal),
      storedMinusProvider: String(verdict.storedMinusProvider),
      storedMinusLedger: String(verdict.storedMinusLedger),
      detail: verdict.detail,
      lastProviderSyncAt: card.statusSyncedAt,
      relatedCardTransactionIds: relatedIds.join(","),
    })
    .onConflictDoNothing()
    .returning({ id: cardBalanceDrift.id });

  if (inserted.length > 0) return { isNew: true };

  /*
   * An OPEN incident already exists. Refresh what we observed — the figures can legitimately
   * move while a drift persists — and count the observation. `status` is untouched: only a
   * human closes one of these.
   */
  await db
    .update(cardBalanceDrift)
    .set({
      kinds: verdict.kinds.join(","),
      severity: verdict.severity,
      providerBalance: snapshot.providerBalance === null ? null : String(snapshot.providerBalance),
      storedBalance: String(snapshot.storedBalance),
      ledgerBalance: String(snapshot.ledgerBalance),
      pendingAmount: String(snapshot.pendingWithdrawalAmount),
      feeTotal: String(snapshot.feeTotal),
      storedMinusProvider: String(verdict.storedMinusProvider),
      storedMinusLedger: String(verdict.storedMinusLedger),
      detail: verdict.detail,
      relatedCardTransactionIds: relatedIds.join(","),
      lastCheckedAt: new Date(),
      checkCount: sql`${cardBalanceDrift.checkCount} + 1`,
    })
    .where(and(eq(cardBalanceDrift.cardId, card.cardId), eq(cardBalanceDrift.status, "OPEN")));
  return { isNew: false };
}

/**
 * Compare every provider-backed card against its issuer.
 *
 * Terminated and archived cards are skipped: a terminated card's balance is not spendable and
 * the issuer may no longer report it, so a difference there is history rather than a finding.
 */
export async function sweepCardBalanceDrift(): Promise<DriftSweepSummary> {
  const summary: DriftSweepSummary = {
    examined: 0,
    agreed: 0,
    inFlight: 0,
    providerUnreadable: 0,
    drifted: 0,
    errors: 0,
  };

  const cards = await db
    .select({
      cardId: virtualCards.cardId,
      userId: virtualCards.userId,
      provider: virtualCards.provider,
      currency: virtualCards.currency,
      balance: virtualCards.balance,
      statusSyncedAt: virtualCards.statusSyncedAt,
    })
    .from(virtualCards)
    .where(
      and(
        isNotNull(virtualCards.provider),
        ne(virtualCards.status, "terminated"),
        isNull(virtualCards.archivedAt),
      ),
    );

  for (const card of cards) {
    summary.examined += 1;
    try {
      const currency = (card.currency ?? "USD").toUpperCase() === "NGN" ? "NGN" : "USD";
      /*
       * `getCard` returns null when the issuer could not be read, and the classifier treats
       * that as PROVIDER_UNREADABLE rather than as zero. A failed read must never look like
       * an empty card — that would raise a critical drift on every card during an outage.
       */
      const issuer = await cardAdapter.getCard(card.cardId, currency, card.provider);
      const { ledgerBalance, feeTotal, ids } = await ledgerFigures(card.cardId);

      const snapshot: CardBalanceSnapshot = {
        providerBalance: typeof issuer?.balance === "number" ? issuer.balance : null,
        storedBalance: Number(card.balance ?? 0),
        ledgerBalance,
        pendingWithdrawalAmount: await pendingWithdrawalTotal(card.cardId),
        feeTotal,
        currency: card.currency ?? "USD",
      };

      const verdict = classifyCardBalanceDrift(snapshot);
      if (!verdict.drifted) {
        if (verdict.reason === "AGREES") summary.agreed += 1;
        else if (verdict.reason === "IN_FLIGHT_EXPLAINS_IT") summary.inFlight += 1;
        else summary.providerUnreadable += 1;
        continue;
      }

      summary.drifted += 1;
      const { isNew } = await recordDrift({ card: { ...card, currency: card.currency }, snapshot, verdict, relatedIds: ids });

      /*
       * Alarm once per incident, not once per observation. A five-minute sweep on an
       * unresolved drift would otherwise raise 288 critical events a day for one fault, and
       * an alert channel that repeats itself is one people learn to close.
       */
      if (isNew) {
        logSecurityEvent("card_balance_drift", {
          userId: card.userId,
          severity: verdict.severity,
          endpoint: "cards/driftSweep",
          details:
            `Card ${card.cardId} (${snapshot.currency}): ${verdict.kinds.join(", ")}. ` +
            `Issuer ${snapshot.providerBalance}, PulsePay ${snapshot.storedBalance}, ` +
            `card ledger ${snapshot.ledgerBalance}. ${verdict.detail}. ` +
            `No balance has been changed — this needs a person.`,
        }).catch(() => {});
        console.error(
          `[CardDrift] ${verdict.severity.toUpperCase()} ${card.cardId}: ` +
            `issuer=${snapshot.providerBalance} stored=${snapshot.storedBalance} ledger=${snapshot.ledgerBalance}`,
        );
      }
    } catch (e: any) {
      summary.errors += 1;
      console.error(`[CardDrift] error on ${card.cardId}:`, e?.message);
    }
  }

  console.log(
    `[CardDrift] examined ${summary.examined}: agreed ${summary.agreed}, in-flight ${summary.inFlight}, ` +
      `provider unreadable ${summary.providerUnreadable}, DRIFTED ${summary.drifted}, errors ${summary.errors}.`,
  );
  return summary;
}

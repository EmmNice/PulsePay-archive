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

async function pendingWithdrawalTotal(cardId: string): Promise<number> {
  const rows = await executeRows<{ total: string | null }>(sql`
    SELECT COALESCE(SUM(amount), 0) AS total
    FROM card_withdrawals
    WHERE card_id = ${cardId} AND status = 'PENDING'
  `);
  return Number(rows[0]?.total ?? 0);
}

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

import { and, eq, isNull, sql } from "drizzle-orm";
import { db } from "../db";
import { rowsOf } from "../dbRows";
import {
  cardLedgerReversals,
  cardTransactions,
  transactions,
  virtualCards,
  wallets,
} from "@workspace/db";
import { logSecurityEvent } from "../securityTelemetry";

export interface LedgerRow {
  id: number;
  type: string;
  amount: number;
  status: string;
  providerRef: string | null;
  reversedAt: Date | null;
}

export interface WalletRow {
  id: number;
  type: string;
  amount: number;
  status: string;
}

export interface RefundBasis {
  refundable: number;
  fromCardLedger: number;
  fromWalletLedger: number;
  routesAgree: boolean;
  cardTransactionIds: number[];
  walletTransactionIds: number[];
  explanation: string;
}

const sameMoney = (a: number, b: number): boolean => Math.abs(a - b) < 0.005;
const round2 = (n: number): number => Math.round(n * 100) / 100;

export function computeUnbackedRefund(input: {
  ledger: LedgerRow[];
  wallet: WalletRow[];
}): RefundBasis {
  const live = input.ledger.filter((r) => r.status === "SUCCESS" && r.reversedAt === null);

  const unbackedCredits = live.filter((r) => r.type === "CREDIT" && r.providerRef === null);
  const unbackedDebits = live.filter((r) => r.type === "DEBIT" && r.providerRef === null);

  const creditTotal = round2(unbackedCredits.reduce((s, r) => s + Math.abs(r.amount), 0));
  const debitTotal = round2(unbackedDebits.reduce((s, r) => s + Math.abs(r.amount), 0));
  const fromCardLedger = round2(creditTotal - debitTotal);

  const liveWallet = input.wallet.filter((r) => r.status === "completed");
  const walletFundings = liveWallet.filter((r) => r.type === "card_funding");
  const walletWithdrawals = liveWallet.filter((r) => r.type === "card_withdrawal");
  const fundedTotal = round2(walletFundings.reduce((s, r) => s + Math.abs(r.amount), 0));
  const withdrawnTotal = round2(walletWithdrawals.reduce((s, r) => s + Math.abs(r.amount), 0));
  const fromWalletLedger = round2(fundedTotal - withdrawnTotal);

  const routesAgree = sameMoney(fromCardLedger, fromWalletLedger);

  const refundable = Math.max(0, routesAgree ? fromCardLedger : Math.min(fromCardLedger, fromWalletLedger));

  return {
    refundable: round2(refundable),
    fromCardLedger,
    fromWalletLedger,
    routesAgree,
    cardTransactionIds: [...unbackedCredits, ...unbackedDebits].map((r) => r.id).sort((a, b) => a - b),
    walletTransactionIds: [...walletFundings, ...walletWithdrawals].map((r) => r.id).sort((a, b) => a - b),
    explanation:
      `card ledger: credits with no issuer reference ${creditTotal} less debits with no issuer ` +
      `reference ${debitTotal} = ${fromCardLedger}; wallet ledger: card_funding ${fundedTotal} ` +
      `less card_withdrawal ${withdrawnTotal} = ${fromWalletLedger}; ` +
      (routesAgree ? "the two routes agree" : "THE TWO ROUTES DISAGREE — execution must refuse"),
  };
}

function walletRowsForCardSql(walletId: number, last4: string) {
  return sql`
    SELECT id, type, amount, status FROM transactions
    WHERE (from_wallet_id = ${walletId} OR to_wallet_id = ${walletId})
      AND type IN ('card_funding','card_withdrawal')
      AND note ILIKE ${"%" + last4 + "%"}
  `;
}

export async function refundBasisForCard(cardId: string): Promise<
  (RefundBasis & { userId: string; walletId: number | null; currency: string }) | null
> {
  const [card] = await db.select().from(virtualCards).where(eq(virtualCards.cardId, cardId));
  if (!card) return null;

  const ledgerRows = await db
    .select()
    .from(cardTransactions)
    .where(eq(cardTransactions.cardId, cardId));

  const [wallet] = await db.select().from(wallets).where(eq(wallets.userId, card.userId));

  const last4 = (card.maskedNumber ?? "").slice(-4);
  const walletRows: any[] = wallet
    ? rowsOf(await db.execute(walletRowsForCardSql(wallet.id, last4)))
    : [];

  const basis = computeUnbackedRefund({
    ledger: ledgerRows.map((r) => ({
      id: r.id,
      type: r.type,
      amount: parseFloat(String(r.amount)),
      status: r.status,
      providerRef: r.providerRef ?? null,
      reversedAt: r.reversedAt ?? null,
    })),
    wallet: walletRows.map((r: any) => ({
      id: r.id,
      type: r.type,
      amount: parseFloat(String(r.amount)),
      status: r.status,
    })),
  });

  return { ...basis, userId: card.userId, walletId: wallet?.id ?? null, currency: card.currency ?? "NGN" };
}

export async function proposeReversal(input: {
  cardId: string;
  incidentRef: string;
  reason: string;
  proposedBy: string;
}): Promise<{ id: number; refundable: number; blocked: string | null } | null> {
  const basis = await refundBasisForCard(input.cardId);
  if (!basis) return null;

  const blocked = !basis.routesAgree
    ? "the card ledger and the wallet ledger disagree about how much is unbacked"
    : basis.refundable <= 0
      ? "nothing is refundable — no unbacked movement remains on this card"
      : null;

  const [row] = await db
    .insert(cardLedgerReversals)
    .values({
      cardId: input.cardId,
      userId: basis.userId,
      walletId: basis.walletId,
      currency: basis.currency,
      incidentRef: input.incidentRef,
      reason: input.reason,
      refundableAmount: basis.refundable.toFixed(2),
      amount: basis.refundable.toFixed(2),
      fromCardLedger: basis.fromCardLedger.toFixed(2),
      fromWalletLedger: basis.fromWalletLedger.toFixed(2),
      routesAgree: basis.routesAgree,
      derivation: basis.explanation,
      relatedCardTransactionIds: basis.cardTransactionIds.join(","),
      relatedWalletTransactionIds: basis.walletTransactionIds.join(","),
      status: blocked ? "BLOCKED" : "PROPOSED",
      blockedReason: blocked,
      proposedBy: input.proposedBy,
    })
    .onConflictDoNothing({ target: cardLedgerReversals.incidentRef })
    .returning();

  if (!row) {
    const [existing] = await db
      .select()
      .from(cardLedgerReversals)
      .where(eq(cardLedgerReversals.incidentRef, input.incidentRef));
    return existing
      ? { id: existing.id, refundable: parseFloat(existing.refundableAmount), blocked: existing.blockedReason ?? null }
      : null;
  }

  await logSecurityEvent("card_ledger_reversal_proposed", {
    userId: basis.userId,
    severity: "high",
    endpoint: "cards/ledgerReversal",
    details:
      `Card ${input.cardId}: a reversal of ${basis.refundable} ${basis.currency} has been PROPOSED ` +
      `(row ${row.id}, incident ${input.incidentRef}). No money has moved. ${basis.explanation}. ` +
      (blocked ? `BLOCKED: ${blocked}.` : "Awaiting finance-admin approval."),
  }).catch(() => {});

  return { id: row.id, refundable: basis.refundable, blocked };
}

export async function executeApprovedReversal(input: {
  reversalId: number;
  executedBy: string;
}): Promise<
  | { ok: true; credited: number; walletTransactionId: number }
  | { ok: false; code: string; message: string }
> {
  return await db.transaction(async (tx) => {
    const claimed = await tx
      .update(cardLedgerReversals)
      .set({ status: "EXECUTING", updatedAt: new Date() })
      .where(and(eq(cardLedgerReversals.id, input.reversalId), eq(cardLedgerReversals.status, "APPROVED")))
      .returning();
    const row = claimed[0];
    if (!row) {
      return {
        ok: false as const,
        code: "NOT_APPROVED",
        message: "This reversal is not awaiting execution — it has already been actioned, or was never approved.",
      };
    }

    if (!row.walletId) {
      await tx
        .update(cardLedgerReversals)
        .set({ status: "FAILED", blockedReason: "no wallet on file", updatedAt: new Date() })
        .where(eq(cardLedgerReversals.id, row.id));
      return { ok: false as const, code: "NO_WALLET", message: "No wallet is on file for this customer." };
    }

    await tx.execute(sql`SELECT id FROM wallets WHERE id = ${row.walletId} FOR UPDATE`);
    await tx.execute(
      sql`SELECT id FROM card_transactions WHERE card_id = ${row.cardId} FOR UPDATE`,
    );

    const ledgerRows: any = await tx.execute(
      sql`SELECT id, type, amount, status, provider_ref, reversed_at
          FROM card_transactions WHERE card_id = ${row.cardId}`,
    );
    const [cardRow]: any[] = rowsOf(
      await tx.execute(sql`SELECT masked_number FROM virtual_cards WHERE card_id = ${row.cardId}`),
    );
    const last4 = String(cardRow?.masked_number ?? "").slice(-4);
    const walletRows: any = await tx.execute(walletRowsForCardSql(row.walletId, last4));
    const recomputed = computeUnbackedRefund({
      ledger: (ledgerRows.rows ?? ledgerRows).map((r: any) => ({
        id: r.id,
        type: r.type,
        amount: parseFloat(String(r.amount)),
        status: r.status,
        providerRef: r.provider_ref ?? null,
        reversedAt: r.reversed_at ?? null,
      })),
      wallet: (walletRows.rows ?? walletRows).map((r: any) => ({
        id: r.id,
        type: r.type,
        amount: parseFloat(String(r.amount)),
        status: r.status,
      })),
    });

    const approved = parseFloat(row.amount);
    if (!recomputed.routesAgree) {
      await tx
        .update(cardLedgerReversals)
        .set({ status: "BLOCKED", blockedReason: recomputed.explanation, updatedAt: new Date() })
        .where(eq(cardLedgerReversals.id, row.id));
      return {
        ok: false as const,
        code: "LEDGERS_DISAGREE",
        message: "The card ledger and the wallet ledger no longer agree. Nothing has been paid.",
      };
    }
    if (approved > recomputed.refundable + 0.004) {
      await tx
        .update(cardLedgerReversals)
        .set({
          status: "BLOCKED",
          blockedReason:
            `approved ${approved} now exceeds the refundable ${recomputed.refundable} — ` +
            `the ledger changed after approval`,
          updatedAt: new Date(),
        })
        .where(eq(cardLedgerReversals.id, row.id));
      return {
        ok: false as const,
        code: "EXCEEDS_REFUNDABLE",
        message:
          `The approved amount (${approved}) is now more than this card's unbacked total ` +
          `(${recomputed.refundable}). Nothing has been paid — re-propose from the current ledger.`,
      };
    }

    const [w] = await tx
      .update(wallets)
      .set({ balance: sql`${wallets.balance} + ${approved.toFixed(2)}::numeric` })
      .where(eq(wallets.id, row.walletId))
      .returning();
    if (!w) throw new Error("wallet vanished inside the reversal transaction");
    const balanceAfter = parseFloat(w.balance);

    const [credit] = await tx
      .insert(transactions)
      .values({
        fromWalletId: null,
        toWalletId: row.walletId,
        amount: approved.toFixed(2),
        type: "reversal",
        direction: "CREDIT",
        status: "completed",
        note:
          `Reversal (admin-approved) — card ···${row.cardId.slice(-4)} funding that never reached ` +
          `the card issuer. Incident ${row.incidentRef}.`,
        availableBalanceBefore: (balanceAfter - approved).toFixed(2),
        availableBalanceAfter: balanceAfter.toFixed(2),
      })
      .returning();

    const ids = recomputed.cardTransactionIds;
    if (ids.length) {
      await tx
        .update(cardTransactions)
        .set({ reversedAt: new Date() })
        .where(
          and(
            eq(cardTransactions.cardId, row.cardId),
            isNull(cardTransactions.reversedAt),
            sql`${cardTransactions.id} = ANY(${sql.raw(`ARRAY[${ids.join(",")}]::int[]`)})`,
          ),
        );
    }

    await tx
      .update(cardLedgerReversals)
      .set({
        status: "EXECUTED",
        executedBy: input.executedBy,
        executedAt: new Date(),
        walletTransactionId: credit?.id ?? null,
        updatedAt: new Date(),
      })
      .where(eq(cardLedgerReversals.id, row.id));

    await logSecurityEvent("card_ledger_reversal_executed", {
      userId: row.userId,
      severity: "critical",
      endpoint: "cards/ledgerReversal",
      details:
        `Card ${row.cardId}: ${approved} ${row.currency} CREDITED to wallet ${row.walletId} as ` +
        `wallet transaction ${credit?.id}. Reversal row ${row.id}, incident ${row.incidentRef}, ` +
        `approved by ${row.approvedBy ?? "unknown"}, executed by ${input.executedBy}. ` +
        `Card ledger rows marked reversed: ${ids.join(",") || "none"}.`,
    }).catch(() => {});

    return { ok: true as const, credited: approved, walletTransactionId: credit?.id ?? 0 };
  });
}

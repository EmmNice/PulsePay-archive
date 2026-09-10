/**
 * Reversing card ledger movement that the issuer never took part in.
 *
 * ## The incident this exists for
 *
 * `fundCardNgn` credited a card's balance and called no provider. A customer funded NGN card
 * `card_nHfPo6M13UmSuaT7hR8f` three times and withdrew twice; the issuer's record of that card
 * is one transaction — the ₦1 creation minimum — and `total_funded: 1`. ₦2,998 of the
 * customer's money entered a card balance no issuer stood behind.
 *
 * Because no provider call was ever made, the naira never left PulsePay. The wallet was
 * debited and PulsePay kept the money. So the correction is entirely internal: there is no
 * provider refund to chase, and nothing to claw back from a third party.
 *
 * See docs/incident-2026-09-09-ngn-card-unbacked-balance.md.
 *
 * ## Why the amount is DERIVED and never passed in
 *
 * The one thing this module must not offer is an API where a caller names an amount. An
 * operator-supplied figure is indistinguishable from a typo, and a reversal is a wallet
 * credit — the direction that costs money if it is wrong. So the amount is computed from the
 * ledger, twice, by two independent routes that must agree:
 *
 *   1. THE CARD LEDGER. Credits the issuer never received, less debits the issuer never paid:
 *      `SUM(CREDIT where provider_ref IS NULL) − SUM(DEBIT where provider_ref IS NULL)`.
 *      `provider_ref` is the discriminator because it holds the issuer's own transaction id —
 *      a row without one is a row no issuer was ever told about. The ₦1 creation credit HAS a
 *      ref (`ref_7kcASUy5w6Pzhu9yngx7`) and is therefore correctly excluded: the issuer really
 *      does hold that ₦1.
 *
 *   2. THE WALLET LEDGER. What the customer actually paid for this card, less what came back:
 *      `SUM(card_funding debits) − SUM(card_withdrawal credits)`.
 *
 * For the card above both routes independently produce ₦2,998. If they DISAGREE the proposal
 * is refused rather than settled at the lower figure, because a disagreement means one of the
 * two ledgers is not describing what this module thinks it is describing, and that is a reason
 * to stop rather than to pay out cautiously.
 *
 * FEE rows are excluded from both. The ₦2,500 issuance fee bought an issued, active card; it
 * is a separate commercial question and not part of an unbacked-funding reversal.
 *
 * ## What this module does NOT do
 *
 * It does not patch `virtual_cards.balance`. The stored balance already agrees with the issuer
 * (₦1 = ₦1) and is correct; the ledger is what disagrees. Writing a balance here would be
 * inventing a third figure. The reversal marks the offending ledger rows reversed and credits
 * the wallet, after which the derived ledger figure and the stored balance agree by
 * construction.
 */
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

/** A ledger row reduced to the three fields the arithmetic needs. */
export interface LedgerRow {
  id: number;
  /** `CREDIT` | `DEBIT` | `FEE` | `REVERSAL` — anything else is ignored by the sum. */
  type: string;
  /** Always the absolute value in the card's currency. FEE rows are stored negative; unused. */
  amount: number;
  status: string;
  /** The issuer's transaction id. `null` means no issuer was ever told about this row. */
  providerRef: string | null;
  reversedAt: Date | null;
}

/** A wallet row reduced to what the cross-check needs. */
export interface WalletRow {
  id: number;
  /** `card_funding` | `card_withdrawal` | anything else (ignored). */
  type: string;
  amount: number;
  status: string;
}

export interface RefundBasis {
  /** What may be credited back, in the CARD's currency. Never negative. */
  refundable: number;
  /** Route 1 — from the card ledger. */
  fromCardLedger: number;
  /** Route 2 — from the wallet ledger. */
  fromWalletLedger: number;
  /** True when the two routes agree to the cent. A false here must block execution. */
  routesAgree: boolean;
  /** The rows the figure came from, for the audit trail. */
  cardTransactionIds: number[];
  walletTransactionIds: number[];
  /** Human-readable derivation, stored on the proposal so the maths is reviewable. */
  explanation: string;
}

/** Cent-level comparison — these are money figures read back from `numeric` columns. */
const sameMoney = (a: number, b: number): boolean => Math.abs(a - b) < 0.005;
const round2 = (n: number): number => Math.round(n * 100) / 100;

/**
 * Derive what is refundable, from both ledgers, with no caller-supplied amount.
 *
 * Pure: no database, no clock, no provider. Every branch is reachable from a unit test, which
 * matters more here than anywhere else in the card code — this function decides how much
 * customer money moves.
 */
export function computeUnbackedRefund(input: {
  ledger: LedgerRow[];
  wallet: WalletRow[];
}): RefundBasis {
  /*
   * Only SUCCESS rows, and only rows not already reversed.
   *
   * A FAILED row never moved anything (the USD card has eight of them, all withdrawals the
   * issuer refused), and a row already carrying `reversed_at` has been dealt with — counting
   * either would refund money twice.
   */
  const live = input.ledger.filter((r) => r.status === "SUCCESS" && r.reversedAt === null);

  /*
   * `provider_ref IS NULL` is the whole test for "the issuer never saw this".
   *
   * It is a property of the DATA rather than a guess about history: the funding route writes
   * the issuer's `transaction.id` onto the row it creates, and the settling webhook writes the
   * provider's reference. A SUCCESS row with neither was recorded by code that called nobody.
   */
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

  /*
   * A negative result is clamped to zero and reported as agreeing only if both routes agree.
   *
   * More was withdrawn than was ever unbackedly funded — which would mean the customer is
   * ahead, not behind. There is nothing to refund in that case, and this must never return a
   * negative number that a caller could sign-flip into a debit.
   */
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

/**
 * The wallet rows belonging to ONE card, as a single SQL predicate.
 *
 * ## Why this is extracted, and what it cost not to be
 *
 * `refundBasisForCard` scoped its wallet query to the card (by the last four digits in the
 * note); `executeApprovedReversal` recomputed the basis with the same TYPE filter but **no card
 * filter**. On a wallet holding one card the two agree, which is why every test passed.
 *
 * On the real wallet they did not. Wallet 9 funds both a naira card and a dollar card, so the
 * recomputation summed ₦11,000 of USD-card fundings and ₦7,289 of USD-card withdrawals into a
 * figure that was supposed to describe the naira card alone. The routes diverged and execution
 * refused with `LEDGERS_DISAGREE`.
 *
 * OBSERVED IN PRODUCTION 2026-09-10: the ₦2,998 reversal was proposed at ₦2,998 by both routes,
 * approved, and then declined at execution. **No money moved and no row was stamped** — the
 * guard did exactly what it exists for. But the disagreement was manufactured by this
 * duplication, not by the ledger, so the guard was protecting against a defect of its own
 * making.
 *
 * One predicate, used by both paths, is the fix. A cross-check whose two halves are computed by
 * two different queries is not a cross-check.
 */
function walletRowsForCardSql(walletId: number, last4: string) {
  return sql`
    SELECT id, type, amount, status FROM transactions
    WHERE (from_wallet_id = ${walletId} OR to_wallet_id = ${walletId})
      AND type IN ('card_funding','card_withdrawal')
      AND note ILIKE ${"%" + last4 + "%"}
  `;
}

/** Read the basis for one card straight from the database. */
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

  /*
   * Wallet rows are matched by the card's last four digits in the note, because
   * `transactions` has no `card_id` column.
   *
   * That is a weaker join than an id, and it is stated plainly rather than hidden: it is used
   * only for the CROSS-CHECK, never as the primary figure. If the note format changes, the
   * cross-check stops agreeing and execution refuses — which is the safe direction. The card
   * ledger remains the authority for the amount.
   */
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

/**
 * Record a PROPOSAL. Moves no money.
 *
 * `incidentRef` is the idempotency key and is UNIQUE in the database, so a second proposal for
 * the same incident on the same card cannot exist — which is the first of the two guarantees
 * that a reversal cannot run twice. The second is the status claim in
 * `executeApprovedReversal`.
 */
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

/**
 * Execute an APPROVED reversal. This is the only function here that moves money.
 *
 * Five guarantees, each implemented rather than asserted in a comment:
 *
 *   · **Cannot run twice.** The status claim is a conditional UPDATE — `SET status='EXECUTING'
 *     WHERE id = ? AND status = 'APPROVED'` — and a caller that claims nothing returns null.
 *     Two concurrent approvals therefore produce one execution and one no-op, because only one
 *     UPDATE can match.
 *   · **Concurrency-safe.** The whole thing is one transaction, and the reversal row, the
 *     wallet row and the card ledger rows are all locked with `FOR UPDATE` before anything is
 *     written.
 *   · **Cannot exceed the refundable amount.** The basis is RECOMPUTED inside the transaction
 *     and compared to the figure that was approved. If the recomputed figure is lower — say a
 *     second withdrawal happened between proposal and approval — the execution aborts. The
 *     approved number is a ceiling, never a target.
 *   · **Linked to the original rows.** The wallet credit carries the reversal id, and every
 *     card ledger row it reverses is stamped with `reversed_at` in the same transaction.
 *   · **Auditable.** `approvedBy`, `executedAt`, the derivation string and both id lists are
 *     persisted, and a critical security event is written.
 */
export async function executeApprovedReversal(input: {
  reversalId: number;
  executedBy: string;
}): Promise<
  | { ok: true; credited: number; walletTransactionId: number }
  | { ok: false; code: string; message: string }
> {
  return await db.transaction(async (tx) => {
    // ── 1. Claim it. Only one caller can win this. ───────────────────────────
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

    // ── 2. Lock the wallet and the card's ledger rows. ───────────────────────
    await tx.execute(sql`SELECT id FROM wallets WHERE id = ${row.walletId} FOR UPDATE`);
    await tx.execute(
      sql`SELECT id FROM card_transactions WHERE card_id = ${row.cardId} FOR UPDATE`,
    );

    // ── 3. RECOMPUTE. The approved figure is a ceiling, not an instruction. ──
    const ledgerRows: any = await tx.execute(
      sql`SELECT id, type, amount, status, provider_ref, reversed_at
          FROM card_transactions WHERE card_id = ${row.cardId}`,
    );
    /*
     * Scoped to THIS CARD, through the same predicate the proposal used.
     *
     * This query used to omit the card filter, so on a wallet funding more than one card it
     * summed every card's movements into a figure meant to describe one. See
     * `walletRowsForCardSql`.
     */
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

    // ── 4. Credit the wallet. ────────────────────────────────────────────────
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

    /*
     * ── 5. Stamp the reversed ledger rows, so the derived figure now agrees. ─
     *
     * Only the rows the basis actually counted, and only if they are still unreversed. The
     * historical rows are NOT deleted or edited: `reversed_at` is added beside them, so the
     * evidence of what happened stays intact and readable.
     */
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

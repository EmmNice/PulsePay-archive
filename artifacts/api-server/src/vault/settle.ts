import { and, eq, sql } from "drizzle-orm";

import { platformRevenue, transactions, vaultPayouts, wallets, type VaultPayout } from "@workspace/db";

import { db } from "../db.js";
import { runningBalance } from "../money.js";
import { penaltyNote } from "./policy.js";
import { PAYOUT_CREDITED, PAYOUT_PENDING } from "./payoutPolicy.js";

const DEFAULT_BATCH_SIZE = 200;

export interface VaultSettlementOutcome {
  scanned: number;
  credited: number;
  creditedAmount: number;
  skipped: number;
  failed: number;
  settled: VaultPayout[];
}

export async function settleOnePayout(
  payoutId: number,
  opts: { now?: Date; database?: typeof db } = {},
): Promise<{ credited: number; payout: VaultPayout } | null> {
  const database = opts.database ?? db;
  const now = opts.now ?? new Date();

  return await database.transaction(async (tx) => {
    const [before] = await tx
      .select()
      .from(vaultPayouts)
      .where(
        and(
          eq(vaultPayouts.id, payoutId),
          eq(vaultPayouts.status, PAYOUT_PENDING),
          sql`${vaultPayouts.availableAt} <= ${now.toISOString()}`,
        ),
      )
      .for("update")
      .limit(1);
    if (!before) return null;

    const gross = Number.parseFloat(before.grossAmount);
    const penalty = Number.parseFloat(before.penaltyAmount);
    const net = Number.parseFloat(before.netAmount);
    if (
      !Number.isFinite(gross) || !Number.isFinite(penalty) || !Number.isFinite(net) ||
      gross < 0 || penalty < 0 || net < 0 || Math.abs(gross - penalty - net) > 0.005
    ) {
      await tx
        .update(vaultPayouts)
        .set({ status: "failed", failureReason: "Stored amounts do not reconcile", creditedAt: null })
        .where(and(eq(vaultPayouts.id, payoutId), eq(vaultPayouts.status, PAYOUT_PENDING)));
      return null;
    }

    const [claimed] = await tx
      .update(vaultPayouts)
      .set({ status: PAYOUT_CREDITED, creditedAt: now })
      .where(
        and(
          eq(vaultPayouts.id, payoutId),
          eq(vaultPayouts.status, PAYOUT_PENDING),
          sql`${vaultPayouts.availableAt} <= ${now.toISOString()}`,
        ),
      )
      .returning();
    if (!claimed) return null;

    if (gross <= 0) return null;

    await tx.execute(sql`SELECT id FROM wallets WHERE id = ${claimed.walletId} FOR UPDATE`);

    const [grossWallet] = await tx
      .update(wallets)
      .set({ balance: sql`${wallets.balance} + ${gross.toFixed(2)}::numeric` })
      .where(eq(wallets.id, claimed.walletId))
      .returning();
    if (!grossWallet) throw new Error("Wallet not found for vault payout");

    const [creditRow] = await tx
      .insert(transactions)
      .values({
        fromWalletId: null,
        toWalletId: claimed.walletId,
        amount: gross.toFixed(2),
        type: "vault_withdrawal",
        status: "completed",
        note: `Vault withdrawal: ${claimed.vaultName ?? `#${claimed.vaultId}`}`,
        ...runningBalance(grossWallet.balance, gross.toFixed(2), "CREDIT"),
      })
      .returning();

    if (penalty > 0) {
      const [netWallet] = await tx
        .update(wallets)
        .set({ balance: sql`${wallets.balance} - ${penalty.toFixed(2)}::numeric` })
        .where(
          and(
            eq(wallets.id, claimed.walletId),
            sql`${wallets.balance} >= ${penalty.toFixed(2)}::numeric`,
          ),
        )
        .returning();
      if (!netWallet) {
        throw new Error(
          `Vault payout ${claimed.id}: balance cannot cover the ₦${penalty.toFixed(2)} break ` +
            "penalty after the gross credit — refusing to overdraw the wallet.",
        );
      }
      await tx.insert(transactions).values({
        fromWalletId: claimed.walletId,
        toWalletId: null,
        amount: penalty.toFixed(2),
        type: "vault_break_penalty",
        status: "completed",
        note: penaltyNote(claimed.vaultName ?? `#${claimed.vaultId}`),
        ...runningBalance(netWallet.balance, penalty.toFixed(2), "DEBIT"),
      });
      await tx.insert(platformRevenue).values({
        type: "vault_break_penalty",
        amount: penalty.toFixed(2),
        referenceId: String(claimed.vaultId),
        description: `Early break penalty for vault ${claimed.vaultId} (payout ${claimed.id})`,
      });
    }

    const [linked] = await tx
      .update(vaultPayouts)
      .set({ transactionId: creditRow?.id ?? null })
      .where(eq(vaultPayouts.id, claimed.id))
      .returning();

    return { credited: net, payout: linked ?? claimed };
  });
}

export async function settleDuePayouts(
  opts: { now?: Date; batchSize?: number; database?: typeof db } = {},
): Promise<VaultSettlementOutcome> {
  const database = opts.database ?? db;
  const now = opts.now ?? new Date();
  const batchSize = opts.batchSize ?? DEFAULT_BATCH_SIZE;

  const due = await database
    .select({ id: vaultPayouts.id })
    .from(vaultPayouts)
    .where(
      and(
        eq(vaultPayouts.status, PAYOUT_PENDING),
        sql`${vaultPayouts.availableAt} <= ${now.toISOString()}`,
      ),
    )
    .orderBy(vaultPayouts.availableAt)
    .limit(batchSize);

  const outcome: VaultSettlementOutcome = {
    scanned: due.length,
    credited: 0,
    creditedAmount: 0,
    skipped: 0,
    failed: 0,
    settled: [],
  };

  for (const { id } of due) {
    try {
      const result = await settleOnePayout(id, { now, database });
      if (result) {
        outcome.credited += 1;
        outcome.creditedAmount += result.credited;
        outcome.settled.push(result.payout);
      } else {
        outcome.skipped += 1;
      }
    } catch (err: any) {
      outcome.failed += 1;
      console.error(
        `[VaultSettle] Payout ${id} failed — claim rolled back, will retry:`,
        err?.message ?? err,
      );
    }
  }

  return outcome;
}

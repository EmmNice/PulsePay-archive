import { and, eq, isNotNull, sql } from "drizzle-orm";

import { transactions, vaultSavings, wallets, type VaultSaving } from "@workspace/db";

import { db } from "../db.js";
import { runningBalance } from "../money.js";

const DEFAULT_BATCH_SIZE = 200;

export interface VaultSweepOutcome {
  scanned: number;
  credited: number;
  creditedAmount: number;
  skipped: number;
  failed: number;
}

export async function sweepOneVault(
  vaultId: number,
  opts: { now?: Date; database?: typeof db } = {},
): Promise<{ credited: number; vault: VaultSaving } | null> {
  const database = opts.database ?? db;
  const now = opts.now ?? new Date();

  return await database.transaction(async (tx) => {
    const [beforeClaim] = await tx
      .select({ savedAmount: vaultSavings.savedAmount })
      .from(vaultSavings)
      .where(
        and(
          eq(vaultSavings.id, vaultId),
          eq(vaultSavings.isCompleted, false),
          eq(vaultSavings.isBroken, false),
          isNotNull(vaultSavings.lockUntil),
          sql`${vaultSavings.lockUntil} <= ${now.toISOString()}`,
        ),
      )
      .for("update")
      .limit(1);
    if (!beforeClaim) return null;

    const [claimed] = await tx
      .update(vaultSavings)
      .set({ isCompleted: true, isLocked: false, savedAmount: "0.00" })
      .where(
        and(
          eq(vaultSavings.id, vaultId),
          eq(vaultSavings.isCompleted, false),
          eq(vaultSavings.isBroken, false),
          isNotNull(vaultSavings.lockUntil),
          sql`${vaultSavings.lockUntil} <= ${now.toISOString()}`,
        ),
      )
      .returning();

    if (!claimed) return null;

    const payout = Number.parseFloat(beforeClaim.savedAmount);
    if (!Number.isFinite(payout) || payout <= 0) {
      return null;
    }

    let [wallet] = await tx.select().from(wallets).where(eq(wallets.userId, claimed.userId));
    if (!wallet) {
      [wallet] = await tx
        .insert(wallets)
        .values({ userId: claimed.userId, balance: "0.00", currency: "NGN" })
        .returning();
    }
    await tx.execute(sql`SELECT id FROM wallets WHERE id = ${wallet.id} FOR UPDATE`);

    const [credited] = await tx
      .update(wallets)
      .set({ balance: sql`${wallets.balance} + ${payout.toFixed(2)}::numeric` })
      .where(eq(wallets.id, wallet.id))
      .returning();

    await tx.insert(transactions).values({
      fromWalletId: null,
      toWalletId: wallet.id,
      amount: payout.toFixed(2),
      type: "vault_maturity",
      status: "completed",
      note: `Vault matured: ${claimed.name}`,
      ...runningBalance(credited.balance, payout.toFixed(2), "CREDIT"),
    });

    return { credited: payout, vault: claimed };
  });
}

export async function sweepMaturedVaults(
  opts: { now?: Date; batchSize?: number; database?: typeof db } = {},
): Promise<VaultSweepOutcome> {
  const database = opts.database ?? db;
  const now = opts.now ?? new Date();
  const batchSize = opts.batchSize ?? DEFAULT_BATCH_SIZE;

  const due = await database
    .select({ id: vaultSavings.id })
    .from(vaultSavings)
    .where(
      and(
        eq(vaultSavings.isCompleted, false),
        eq(vaultSavings.isBroken, false),
        isNotNull(vaultSavings.lockUntil),
        sql`${vaultSavings.lockUntil} <= ${now.toISOString()}`,
      ),
    )
    .limit(batchSize);

  const outcome: VaultSweepOutcome = {
    scanned: due.length,
    credited: 0,
    creditedAmount: 0,
    skipped: 0,
    failed: 0,
  };

  for (const { id } of due) {
    try {
      const result = await sweepOneVault(id, { now, database });
      if (result) {
        outcome.credited += 1;
        outcome.creditedAmount += result.credited;
      } else {
        outcome.skipped += 1;
      }
    } catch (err: any) {
      outcome.failed += 1;
      console.error(`[VaultSweep] Vault ${id} failed — claim rolled back, will retry:`, err?.message ?? err);
    }
  }

  return outcome;
}

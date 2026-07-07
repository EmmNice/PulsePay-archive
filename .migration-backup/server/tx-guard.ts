/**
 * Transaction Guard — Ownership & Immutability Enforcement
 *
 * assertNotTerminal  — blocks writes on completed/failed transactions
 * assertOwnsWallet   — verifies a user owns the wallet they're operating on
 * assertOwnsTx       — verifies a user owns a transaction (via wallet)
 *
 * All functions throw typed errors; callers catch and map to HTTP responses.
 */

import { db } from "./db";
import { transactions, wallets } from "@shared/schema";
import { eq } from "drizzle-orm";

export const TERMINAL_TX_STATUSES = new Set(["completed", "failed"]);

export class TerminalStateError extends Error {
  readonly txId: number;
  readonly currentStatus: string;
  constructor(txId: number, status: string) {
    super(`Transaction ${txId} is in terminal state '${status}' and cannot be modified.`);
    this.name = "TerminalStateError";
    this.txId = txId;
    this.currentStatus = status;
  }
}

export class OwnershipError extends Error {
  constructor(resource: string) {
    super(`Access denied: you do not own ${resource}.`);
    this.name = "OwnershipError";
  }
}

/**
 * Loads a transaction and throws if it is already in a terminal state.
 * Must be called inside a DB transaction for full concurrency safety.
 */
export async function assertNotTerminal(txId: number): Promise<typeof transactions.$inferSelect> {
  const [tx] = await db.select().from(transactions).where(eq(transactions.id, txId));
  if (!tx) throw Object.assign(new Error(`Transaction ${txId} not found`), { statusCode: 404 });
  if (TERMINAL_TX_STATUSES.has(tx.status)) {
    throw new TerminalStateError(txId, tx.status);
  }
  return tx;
}

/**
 * Asserts the given user owns the given wallet.
 */
export async function assertOwnsWallet(userId: string, walletId: number): Promise<typeof wallets.$inferSelect> {
  const [wallet] = await db.select().from(wallets).where(eq(wallets.id, walletId));
  if (!wallet) throw Object.assign(new Error(`Wallet ${walletId} not found`), { statusCode: 404 });
  if (wallet.userId !== userId) {
    throw new OwnershipError(`wallet ${walletId}`);
  }
  return wallet;
}

/**
 * Asserts the given user owns a transaction (via the fromWalletId → wallet.userId link).
 */
export async function assertOwnsTx(userId: string, txId: number): Promise<typeof transactions.$inferSelect> {
  const result = await db
    .select({ tx: transactions, wallet: wallets })
    .from(transactions)
    .leftJoin(wallets, eq(transactions.fromWalletId, wallets.id))
    .where(eq(transactions.id, txId));

  if (!result.length) throw Object.assign(new Error(`Transaction ${txId} not found`), { statusCode: 404 });
  const { tx, wallet } = result[0];
  if (!wallet || wallet.userId !== userId) {
    throw new OwnershipError(`transaction ${txId}`);
  }
  return tx;
}

/**
 * Express middleware factory: ensures a transaction is not in a terminal state
 * before an admin mutates it. Expects :txId in req.params.
 */
export function requireMutableTx() {
  return async (req: any, res: any, next: any) => {
    try {
      await assertNotTerminal(Number(req.params.txId));
      next();
    } catch (err: any) {
      if (err instanceof TerminalStateError) {
        return res.status(409).json({
          message: err.message,
          code: "TERMINAL_STATE",
          currentStatus: err.currentStatus,
        });
      }
      if (err.statusCode === 404) return res.status(404).json({ message: err.message });
      next(err);
    }
  };
}

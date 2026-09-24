import { and, eq, inArray, isNotNull, lt, or, sql } from "drizzle-orm";
import { db } from "./db";
import { idempotencyKeys, transactions } from "@workspace/db";

export const TERMINAL_TX_STATUSES = ["completed", "refunded", "failed"] as const;

const CRASHED_HANDLER_AFTER_MS = 10 * 60 * 1000;

const MAX_PER_PASS = 200;

export interface IdempotencyReconcileResult {
  promoted: number;
  released: number;
  stillInFlight: number;
  unresolvable: number;
}

export function transactionIdFromMoneyRef(moneyRef: string | null | undefined): number | null {
  const m = /(?:^|[:\s])tx=(\d+)(?:$|[:\s])/.exec(String(moneyRef ?? ""));
  if (!m?.[1]) return null;
  const id = Number(m[1]);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export async function reconcileBoundIdempotencyKeys(): Promise<IdempotencyReconcileResult> {
  const result: IdempotencyReconcileResult = {
    promoted: 0,
    released: 0,
    stillInFlight: 0,
    unresolvable: 0,
  };

  const promoted = await db
    .update(idempotencyKeys)
    .set({ state: "indeterminate", settledAt: new Date() })
    .where(
      and(
        eq(idempotencyKeys.state, "in_progress"),
        isNotNull(idempotencyKeys.moneyRef),
        lt(idempotencyKeys.createdAt, new Date(Date.now() - CRASHED_HANDLER_AFTER_MS)),
      ),
    )
    .returning({ id: idempotencyKeys.id, moneyRef: idempotencyKeys.moneyRef });

  result.promoted = promoted.length;
  for (const row of promoted) {
    console.warn(
      `[IdempotencyRecon] key #${row.id} was left in_progress by a handler that never ` +
        `finished (${row.moneyRef}). Marked indeterminate so it is counted and can be ` +
        "released once its transaction settles.",
    );
  }

  const parked = await db
    .select({ id: idempotencyKeys.id, moneyRef: idempotencyKeys.moneyRef, scope: idempotencyKeys.scope })
    .from(idempotencyKeys)
    .where(and(eq(idempotencyKeys.state, "indeterminate"), isNotNull(idempotencyKeys.moneyRef)))
    .limit(MAX_PER_PASS);

  for (const row of parked) {
    const txId = transactionIdFromMoneyRef(row.moneyRef);
    if (txId === null) {
      result.unresolvable += 1;
      console.warn(
        `[IdempotencyRecon] key #${row.id} (${row.scope}) is parked with an unparseable ` +
          `binding "${row.moneyRef}" — it cannot be released automatically. Resolve it by hand.`,
      );
      continue;
    }

    const [tx] = await db
      .select({ status: transactions.status })
      .from(transactions)
      .where(eq(transactions.id, txId))
      .limit(1);

    if (!tx) {
      result.unresolvable += 1;
      console.warn(
        `[IdempotencyRecon] key #${row.id} (${row.scope}) names transaction ${txId}, which ` +
          "does not exist. Left parked — releasing on a missing transaction would be guessing.",
      );
      continue;
    }

    if (!(TERMINAL_TX_STATUSES as readonly string[]).includes(tx.status)) {
      result.stillInFlight += 1;
      continue;
    }

    const deleted = await db
      .delete(idempotencyKeys)
      .where(and(eq(idempotencyKeys.id, row.id), eq(idempotencyKeys.state, "indeterminate")))
      .returning({ id: idempotencyKeys.id });

    if (deleted.length) {
      result.released += 1;
      console.log(
        `[IdempotencyRecon] released key #${row.id} (${row.scope}) — transaction ${txId} is ` +
          `"${tx.status}", so the outcome is known and the customer can transact again.`,
      );
    }
  }

  return result;
}

export async function releaseParkedIdempotencyKey(id: number): Promise<boolean> {
  const deleted = await db
    .delete(idempotencyKeys)
    .where(and(eq(idempotencyKeys.id, id), eq(idempotencyKeys.state, "indeterminate")))
    .returning({ id: idempotencyKeys.id });
  return deleted.length > 0;
}

export async function describeParkedIdempotencyKeys(): Promise<{
  awaitingOutcome: number;
  needsAHuman: number;
}> {
  const parked = await db
    .select({ moneyRef: idempotencyKeys.moneyRef })
    .from(idempotencyKeys)
    .where(eq(idempotencyKeys.state, "indeterminate"))
    .limit(500);

  let awaitingOutcome = 0;
  let needsAHuman = 0;
  for (const row of parked) {
    if (transactionIdFromMoneyRef(row.moneyRef) === null) needsAHuman += 1;
    else awaitingOutcome += 1;
  }
  return { awaitingOutcome, needsAHuman };
}

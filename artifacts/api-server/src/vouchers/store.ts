/**
 * Every read and write of `voucher_orders`, in one place.
 *
 * The routes and the reconciler both go through here rather than issuing their own queries, for one
 * specific reason: a voucher code and PIN are a bearer instrument, and the difference between a
 * query that selects them and one that does not is a single word in a column list. Centralising the
 * queries makes "which code paths can read a secret" a question with a short, checkable answer —
 * `voucherSecretsFor` is the only function in the codebase that selects the encrypted columns, and
 * `encryptPii` is called in exactly one place, so plaintext cannot be stored by accident.
 */
import { and, asc, eq, isNull, lt, or, sql } from "drizzle-orm";
import { transactions, voucherOrders } from "@workspace/db";

import { db } from "../db";
import { pool } from "../db.js";
import { assertKycEncryptionConfigured, decryptPii, encryptPii } from "../piiCrypto";

/** The column list that may be shown to a customer. Deliberately does NOT include the secrets. */
const publicColumns = {
  id: voucherOrders.id,
  transactionId: voucherOrders.transactionId,
  productCode: voucherOrders.productCode,
  productName: voucherOrders.productName,
  faceValue: voucherOrders.faceValue,
  amountPaid: voucherOrders.amountPaid,
  currency: voucherOrders.currency,
  status: voucherOrders.status,
  providerStatus: voucherOrders.providerStatus,
  voucherSerial: voucherOrders.voucherSerial,
  balance: voucherOrders.balance,
  balanceUpdatedAt: voucherOrders.balanceUpdatedAt,
  expiresAt: voucherOrders.expiresAt,
  revealedAt: voucherOrders.revealedAt,
  revealCount: voucherOrders.revealCount,
  failureReason: voucherOrders.failureReason,
  createdAt: voucherOrders.createdAt,
} as const;

export type PublicVoucherOrder = {
  [K in keyof typeof publicColumns]: unknown;
};

// ── The table guard ─────────────────────────────────────────────────────────

/**
 * Has the boot migration actually created the table?
 *
 * ## Why this function exists at all
 *
 * `runVoucherMigration` is deliberately NOT fail-closed: a failure is logged and the server carries
 * on, because refusing to boot would take transfers, cards and bills down over one disabled product.
 * The cost of that decision is that a deployment can be serving traffic with `vouchers_enabled` on
 * and no table to write to — and the shape of that failure is the worst available:
 *
 *   wallet debited → provider charged → real voucher code returned → INSERT fails → code lost.
 *
 * Money gone, gift card bought, nothing to show the customer, and the code exists only in a log we
 * are not allowed to write it to. So the purchase path calls this BEFORE it debits anybody. This is
 * the check that the migration's docblock promises exists; if it is ever removed, the migration has
 * to become fail-closed in the same change.
 *
 * ## Why the positive result is cached and the negative one is not
 *
 * A table cannot un-exist, so one success is permanent and re-asking would add a round trip to every
 * purchase. A failure, on the other hand, is expected to be fixed while the process is running — an
 * operator runs the migration by hand and the next attempt should succeed without a redeploy.
 */
let tableConfirmed = false;

export async function voucherTableReady(): Promise<boolean> {
  if (tableConfirmed) return true;
  try {
    const { rows } = await pool.query(`SELECT to_regclass('public.voucher_orders') AS t`);
    const present = !!rows?.[0]?.t;
    if (present) tableConfirmed = true;
    return present;
  } catch (err: any) {
    console.error(`[Vouchers] could not check for the voucher_orders table: ${String(err?.message ?? err)}`);
    return false;
  }
}

/** For tests: forget the cached confirmation. */
export function resetVoucherTableCache(): void {
  tableConfirmed = false;
}

export class VoucherTableMissingError extends Error {
  constructor() {
    super(
      "The voucher_orders table does not exist on this deployment, so a gift card cannot be " +
        "recorded. Refusing before any wallet is debited — run the voucher migration.",
    );
    this.name = "VoucherTableMissingError";
  }
}

export async function assertVoucherTableReady(): Promise<void> {
  if (!(await voucherTableReady())) throw new VoucherTableMissingError();
}

// ── Writes ──────────────────────────────────────────────────────────────────

/**
 * The row, written BEFORE the provider is called.
 *
 * Order matters and is the same lesson `vtpass.ts` records: the reference must be persisted before
 * the call that uses it, or a crash between the two leaves a paid-for order nobody can requery,
 * because the only handle on it is a string that existed solely in a dead process's memory.
 */
export async function createPendingVoucherOrder(input: {
  userId: string;
  transactionId: number;
  providerReference: string;
  productCode: string;
  productName: string | null;
  faceValue: number;
  amountPaid: number;
  currency: string;
}): Promise<{ id: number }> {
  const [row] = await db
    .insert(voucherOrders)
    .values({
      userId: input.userId,
      transactionId: input.transactionId,
      provider: "suregifts",
      providerReference: input.providerReference,
      productCode: input.productCode,
      productName: input.productName,
      faceValue: input.faceValue.toFixed(2),
      amountPaid: input.amountPaid.toFixed(2),
      currency: input.currency,
      status: "pending",
    })
    .returning({ id: voucherOrders.id });
  return row;
}

/**
 * Store the voucher itself — the ONLY function that writes the code and the PIN.
 *
 * `assertKycEncryptionConfigured()` runs first and throws rather than falling back to a development
 * key. A voucher encrypted under a dev key in production is unrecoverable: the customer paid, the
 * provider issued a real code, and we would hold ciphertext no deployed process can open. Failing
 * loudly leaves the row `pending` for the reconciler, which can requery and re-store it once the key
 * is configured.
 *
 * The update is conditional on the row still being `pending`. A sweep and a webhook can both arrive
 * with the same voucher, and a second write would overwrite the stored ciphertext with a fresh
 * encryption of the same secret — harmless in itself, but it would also reset `revealed_at` bookkeeping
 * and make the audit trail lie about when the code was first available.
 */
export async function markVoucherIssued(input: {
  orderId: number;
  code: string;
  pin: string | null;
  serial: string | null;
  providerOrderNumber: string | null;
  providerStatus: string | null;
  expiresAt: Date | null;
  faceValue?: number | null;
}): Promise<boolean> {
  assertKycEncryptionConfigured();

  const claimed = await db
    .update(voucherOrders)
    .set({
      status: "issued",
      voucherCodeEncrypted: encryptPii(input.code),
      voucherPinEncrypted: input.pin ? encryptPii(input.pin) : null,
      voucherSerial: input.serial,
      providerOrderNumber: input.providerOrderNumber,
      providerStatus: input.providerStatus,
      expiresAt: input.expiresAt,
      ...(typeof input.faceValue === "number" && Number.isFinite(input.faceValue)
        ? { faceValue: input.faceValue.toFixed(2) }
        : {}),
      updatedAt: new Date(),
    })
    .where(and(eq(voucherOrders.id, input.orderId), eq(voucherOrders.status, "pending")))
    .returning({ id: voucherOrders.id });

  return claimed.length > 0;
}

/**
 * The provider stated that no voucher exists.
 *
 * Kept distinct from `markVoucherRefunded` because they are different facts: this one says the order
 * failed, that one says the money has been returned. Collapsing them would make a failed refund
 * indistinguishable from a successful one — exactly the row a human needs to find.
 */
export async function markVoucherFailed(input: {
  orderId: number;
  providerStatus: string | null;
  failureReason: string;
}): Promise<boolean> {
  const claimed = await db
    .update(voucherOrders)
    .set({
      status: "failed",
      providerStatus: input.providerStatus,
      failureReason: input.failureReason.slice(0, 500),
      updatedAt: new Date(),
    })
    .where(and(eq(voucherOrders.id, input.orderId), eq(voucherOrders.status, "pending")))
    .returning({ id: voucherOrders.id });
  return claimed.length > 0;
}

/** The debit has been returned. Terminal. */
export async function markVoucherRefunded(input: {
  orderId: number;
  providerStatus?: string | null;
  failureReason?: string;
}): Promise<void> {
  await db
    .update(voucherOrders)
    .set({
      status: "refunded",
      ...(input.providerStatus ? { providerStatus: input.providerStatus } : {}),
      ...(input.failureReason ? { failureReason: input.failureReason.slice(0, 500) } : {}),
      updatedAt: new Date(),
    })
    .where(eq(voucherOrders.id, input.orderId));
}

/**
 * Record that we asked again and learned nothing conclusive.
 *
 * `requeryCount` and `lastRequeryAt` exist to drive the sweep's ordering and its escalation, so this
 * must be written even on a pass that changes nothing else — a sweep that forgets to stamp the row it
 * examined will pick the same row for ever and starve every other pending order.
 */
export async function bumpVoucherRequery(input: {
  orderId: number;
  providerStatus?: string | null;
}): Promise<void> {
  await db
    .update(voucherOrders)
    .set({
      lastRequeryAt: new Date(),
      requeryCount: sql`${voucherOrders.requeryCount} + 1`,
      ...(input.providerStatus ? { providerStatus: input.providerStatus } : {}),
      updatedAt: new Date(),
    })
    .where(eq(voucherOrders.id, input.orderId));
}

/**
 * A provider-owned balance snapshot, matched by SERIAL.
 *
 * The serial is the identifier because it is stored in plaintext for exactly this purpose — a voucher
 * can be found without decrypting its code. Returns whether a row matched, so a caller can tell an
 * applied balance from an event about a voucher that is not ours.
 *
 * Never computed locally. Redemption happens at a merchant till we have no part in, so any local
 * arithmetic drifts the moment a redemption we never saw goes through — see the column's docblock.
 */
export async function recordVoucherBalance(input: {
  serial?: string;
  orderId?: number;
  balance: number;
}): Promise<boolean> {
  const where =
    input.orderId !== undefined
      ? eq(voucherOrders.id, input.orderId)
      : eq(voucherOrders.voucherSerial, String(input.serial ?? ""));

  const updated = await db
    .update(voucherOrders)
    .set({
      balance: input.balance.toFixed(2),
      balanceUpdatedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(where)
    .returning({ id: voucherOrders.id });

  return updated.length > 0;
}

/**
 * The wallet a voucher transaction was debited from.
 *
 * Read rather than passed, because the webhook and the sweep arrive with no request context. It is the
 * transaction's OWN source wallet — the customer's main processing wallet — so a refund can only ever
 * go back where the money came from, never to a wallet id supplied by a caller.
 */
export async function walletIdForTransaction(transactionId: number): Promise<number | null> {
  const [row] = await db
    .select({ walletId: transactions.fromWalletId })
    .from(transactions)
    .where(eq(transactions.id, transactionId))
    .limit(1);
  return row?.walletId ?? null;
}

// ── Reads ───────────────────────────────────────────────────────────────────

/** The customer's own vouchers, newest first. Cannot return a secret — see `publicColumns`. */
export async function listVoucherOrders(userId: string, limit = 50): Promise<PublicVoucherOrder[]> {
  return (await db
    .select(publicColumns)
    .from(voucherOrders)
    .where(eq(voucherOrders.userId, userId))
    .orderBy(sql`${voucherOrders.createdAt} DESC`)
    .limit(Math.min(Math.max(1, limit), 200))) as unknown as PublicVoucherOrder[];
}

/** One voucher, public fields only, scoped to its owner. */
export async function getVoucherOrder(
  userId: string,
  orderId: number,
): Promise<PublicVoucherOrder | null> {
  const [row] = await db
    .select(publicColumns)
    .from(voucherOrders)
    .where(and(eq(voucherOrders.id, orderId), eq(voucherOrders.userId, userId)))
    .limit(1);
  return (row as unknown as PublicVoucherOrder) ?? null;
}

/** Look a row up by the reference we sent the provider. Used by the webhook and by support. */
export async function findVoucherOrderByReference(reference: string): Promise<{
  id: number;
  transactionId: number;
  userId: string;
  status: string;
  amountPaid: string;
  /**
   * OUR stored reference, returned so a requery uses the PERSISTED string rather than the one the
   * caller was handed. A webhook's `reference` is attacker-influenced input; this one is ours.
   */
  providerReference: string;
} | null> {
  const [row] = await db
    .select({
      id: voucherOrders.id,
      transactionId: voucherOrders.transactionId,
      userId: voucherOrders.userId,
      status: voucherOrders.status,
      amountPaid: voucherOrders.amountPaid,
      providerReference: voucherOrders.providerReference,
    })
    .from(voucherOrders)
    .where(eq(voucherOrders.providerReference, reference))
    .limit(1);
  return row ?? null;
}

/**
 * THE ONLY function that reads the bearer secret.
 *
 * Separate from `getVoucherOrder` so that every caller who needs a code is visible in a grep for this
 * one name — the reveal route and nothing else. It takes the owner's id rather than trusting a caller
 * to have checked, because "the ownership check was two functions up" is how a decrypted code ends up
 * in the wrong person's response.
 *
 * A decrypt failure propagates. It must never be caught and turned into a placeholder: a fabricated
 * code shown to a customer is worse than an error, because they would try to spend it.
 */
export async function voucherSecretsFor(
  userId: string,
  orderId: number,
): Promise<{ id: number; status: string; code: string; pin: string | null; serial: string | null; expiresAt: Date | null } | null> {
  const [row] = await db
    .select({
      id: voucherOrders.id,
      status: voucherOrders.status,
      codeEnc: voucherOrders.voucherCodeEncrypted,
      pinEnc: voucherOrders.voucherPinEncrypted,
      serial: voucherOrders.voucherSerial,
      expiresAt: voucherOrders.expiresAt,
    })
    .from(voucherOrders)
    .where(and(eq(voucherOrders.id, orderId), eq(voucherOrders.userId, userId)))
    .limit(1);

  if (!row) return null;
  if (row.status !== "issued" || !row.codeEnc) {
    return { id: row.id, status: row.status, code: "", pin: null, serial: row.serial, expiresAt: row.expiresAt };
  }

  return {
    id: row.id,
    status: row.status,
    code: decryptPii(row.codeEnc),
    pin: row.pinEnc ? decryptPii(row.pinEnc) : null,
    serial: row.serial,
    expiresAt: row.expiresAt,
  };
}

/** Audit the fact of a reveal. The credential itself is never recorded anywhere. */
export async function recordVoucherReveal(orderId: number): Promise<void> {
  await db
    .update(voucherOrders)
    .set({
      revealedAt: new Date(),
      revealCount: sql`${voucherOrders.revealCount} + 1`,
      updatedAt: new Date(),
    })
    .where(eq(voucherOrders.id, orderId));
}

/**
 * The sweep's work list: unresolved orders whose transaction is still undecided.
 *
 * Three predicates, each doing a specific job:
 *
 *   · `voucher_orders.status = 'pending'` — the orders that have not resolved.
 *   · `transactions.status = 'processing'` — the debit is still undecided. Joining on this rather
 *     than trusting the voucher row alone means a transaction some other path has already refunded or
 *     completed is never re-examined, which is what keeps a sweep and a webhook from both acting.
 *   · an age floor — a purchase still inside its own request must never be swept, or the sweep and the
 *     request would call the provider about the same order at the same time.
 *
 * Ordered by `last_requery_at NULLS FIRST` so a row that has never been asked about goes first. The
 * `voucher_orders_sweep_idx` index exists for exactly this ordering.
 */
export async function pendingVoucherOrdersForSweep(opts: {
  olderThan: Date;
  limit: number;
}): Promise<
  Array<{
    orderId: number;
    userId: string;
    transactionId: number;
    providerReference: string;
    amountPaid: string;
    requeryCount: number;
    createdAt: Date | null;
    fromWalletId: number | null;
    reconciliationStatus: string | null;
  }>
> {
  return await db
    .select({
      orderId: voucherOrders.id,
      userId: voucherOrders.userId,
      transactionId: voucherOrders.transactionId,
      providerReference: voucherOrders.providerReference,
      amountPaid: voucherOrders.amountPaid,
      requeryCount: voucherOrders.requeryCount,
      createdAt: voucherOrders.createdAt,
      fromWalletId: transactions.fromWalletId,
      /* Read so an escalation can fire ONCE rather than on every pass. See the reconciler. */
      reconciliationStatus: transactions.reconciliationStatus,
    })
    .from(voucherOrders)
    .innerJoin(transactions, eq(transactions.id, voucherOrders.transactionId))
    .where(
      and(
        eq(voucherOrders.status, "pending"),
        eq(transactions.status, "processing"),
        lt(voucherOrders.createdAt, opts.olderThan),
      ),
    )
    .orderBy(
      // NULLS FIRST is the point: never-requeried rows are the ones a customer is waiting on.
      sql`${voucherOrders.lastRequeryAt} ASC NULLS FIRST`,
      asc(voucherOrders.id),
    )
    .limit(opts.limit);
}

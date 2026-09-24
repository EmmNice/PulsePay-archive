import { and, asc, eq, isNull, lt, or, sql } from "drizzle-orm";
import { transactions, voucherOrders } from "@workspace/db";

import { db } from "../db";
import { pool } from "../db.js";
import { assertKycEncryptionConfigured, decryptPii, encryptPii } from "../piiCrypto";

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

export async function walletIdForTransaction(transactionId: number): Promise<number | null> {
  const [row] = await db
    .select({ walletId: transactions.fromWalletId })
    .from(transactions)
    .where(eq(transactions.id, transactionId))
    .limit(1);
  return row?.walletId ?? null;
}

export async function listVoucherOrders(userId: string, limit = 50): Promise<PublicVoucherOrder[]> {
  return (await db
    .select(publicColumns)
    .from(voucherOrders)
    .where(eq(voucherOrders.userId, userId))
    .orderBy(sql`${voucherOrders.createdAt} DESC`)
    .limit(Math.min(Math.max(1, limit), 200))) as unknown as PublicVoucherOrder[];
}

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

export async function findVoucherOrderByReference(reference: string): Promise<{
  id: number;
  transactionId: number;
  userId: string;
  status: string;
  amountPaid: string;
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
      sql`${voucherOrders.lastRequeryAt} ASC NULLS FIRST`,
      asc(voucherOrders.id),
    )
    .limit(opts.limit);
}

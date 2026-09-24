import { createHash, randomBytes } from "crypto";
import { eq, and, isNotNull } from "drizzle-orm";
import { users } from "@workspace/db";
import { db } from "./db.js";
import { hashBiometricToken, safeHashEquals } from "./biometricAuth.js";

export const TXN_BIOMETRIC_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export const TXN_BIOMETRIC_GRANT_TTL_MS = 90 * 1000;

const TOKEN_BYTES = 32;

export const TXN_BIOMETRIC_SCOPES = [
  "transfer",
  "card_fund",
  "card_withdraw",
  "card_create",
  "card_reveal",
  "card_terminate",
  "voucher_purchase",
  "voucher_reveal",
] as const;

export type TxnBiometricScope = (typeof TXN_BIOMETRIC_SCOPES)[number];

export function isTxnBiometricScope(value: unknown): value is TxnBiometricScope {
  return typeof value === "string" && (TXN_BIOMETRIC_SCOPES as readonly string[]).includes(value);
}

export interface IssuedTxnBiometricToken {
  token: string;
  expiresAt: Date;
}

export async function issueTxnBiometricToken(
  userId: string,
  deviceId: string,
  now: Date = new Date(),
): Promise<IssuedTxnBiometricToken> {
  const token = randomBytes(TOKEN_BYTES).toString("hex");
  const expiresAt = new Date(now.getTime() + TXN_BIOMETRIC_TOKEN_TTL_MS);

  await db
    .update(users)
    .set({
      txnBiometricTokenHash: hashBiometricToken(token),
      txnBiometricTokenDeviceId: deviceId,
      txnBiometricTokenExpiresAt: expiresAt,
      txnBiometricTokenIssuedAt: now,
      updatedAt: now,
    })
    .where(eq(users.id, userId));

  return { token, expiresAt };
}

export type TxnBiometricRedemption =
  | { ok: true; userId: string; rotated: IssuedTxnBiometricToken }
  | { ok: false; reason: "invalid" | "expired" | "device_mismatch" };

export async function redeemTxnBiometricToken(
  presentedToken: string,
  deviceId: string,
  now: Date = new Date(),
): Promise<TxnBiometricRedemption> {
  if (!presentedToken || !deviceId) return { ok: false, reason: "invalid" };

  const presentedHash = hashBiometricToken(presentedToken);

  const [row] = await db
    .select({
      id: users.id,
      hash: users.txnBiometricTokenHash,
      deviceId: users.txnBiometricTokenDeviceId,
      expiresAt: users.txnBiometricTokenExpiresAt,
    })
    .from(users)
    .where(
      and(
        eq(users.txnBiometricTokenHash, presentedHash),
        isNotNull(users.txnBiometricTokenHash),
      ),
    );

  if (!row || !row.hash) return { ok: false, reason: "invalid" };

  if (!safeHashEquals(row.hash, presentedHash)) return { ok: false, reason: "invalid" };

  if (!row.deviceId || row.deviceId !== deviceId) {
    await revokeTxnBiometricToken(row.id, now);
    return { ok: false, reason: "device_mismatch" };
  }

  if (!row.expiresAt || row.expiresAt.getTime() <= now.getTime()) {
    await revokeTxnBiometricToken(row.id, now);
    return { ok: false, reason: "expired" };
  }

  const nextToken = randomBytes(TOKEN_BYTES).toString("hex");
  const nextExpiry = new Date(now.getTime() + TXN_BIOMETRIC_TOKEN_TTL_MS);

  const updated = await db
    .update(users)
    .set({
      txnBiometricTokenHash: hashBiometricToken(nextToken),
      txnBiometricTokenExpiresAt: nextExpiry,
      txnBiometricTokenIssuedAt: now,
      updatedAt: now,
    })
    .where(and(eq(users.id, row.id), eq(users.txnBiometricTokenHash, presentedHash)))
    .returning({ id: users.id });

  if (updated.length === 0) return { ok: false, reason: "invalid" };

  return { ok: true, userId: row.id, rotated: { token: nextToken, expiresAt: nextExpiry } };
}

export async function revokeTxnBiometricToken(
  userId: string,
  now: Date = new Date(),
): Promise<void> {
  await db
    .update(users)
    .set({
      txnBiometricTokenHash: null,
      txnBiometricTokenDeviceId: null,
      txnBiometricTokenExpiresAt: null,
      txnBiometricTokenIssuedAt: null,
      updatedAt: now,
    })
    .where(eq(users.id, userId));
}

export async function txnBiometricEnrolmentStatus(
  userId: string,
  now: Date = new Date(),
): Promise<{ enrolled: boolean; expiresAt: Date | null }> {
  const [row] = await db
    .select({
      hash: users.txnBiometricTokenHash,
      expiresAt: users.txnBiometricTokenExpiresAt,
    })
    .from(users)
    .where(eq(users.id, userId));

  const live = !!row?.hash && !!row.expiresAt && row.expiresAt.getTime() > now.getTime();
  return { enrolled: live, expiresAt: live ? (row?.expiresAt ?? null) : null };
}

export interface TxnBiometricGrantRecord {
  hash: string;
  scope: TxnBiometricScope;
  deviceId: string;
  expiresAt: number;
  amount?: number | null;
}

export interface TxnBiometricGrantHolder {
  txnBiometricGrant?: TxnBiometricGrantRecord | null;
}

export const TXN_BIOMETRIC_GRANT_SESSION_KEY = "txnBiometricGrant" as const;

export function hashTxnBiometricGrant(nonce: string): string {
  return createHash("sha256").update(nonce, "utf8").digest("hex");
}

export function issueTxnBiometricGrant(
  session: TxnBiometricGrantHolder,
  scope: TxnBiometricScope,
  deviceId: string,
  now: Date = new Date(),
  amount: number | null = null,
): { nonce: string; expiresAt: Date } {
  const nonce = randomBytes(TOKEN_BYTES).toString("hex");
  const expiresAt = new Date(now.getTime() + TXN_BIOMETRIC_GRANT_TTL_MS);
  session.txnBiometricGrant = {
    hash: hashTxnBiometricGrant(nonce),
    scope,
    deviceId,
    expiresAt: expiresAt.getTime(),
    amount: normaliseGrantAmount(amount),
  };
  return { nonce, expiresAt };
}

function normaliseGrantAmount(amount: unknown): number | null {
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) return null;
  return Math.round(amount * 100);
}

export type GrantConsumption =
  | { ok: true; scope: TxnBiometricScope }
  | { ok: false; reason: "absent" | "expired" | "mismatch" | "scope" | "amount" };

export function consumeTxnBiometricGrant(
  session: TxnBiometricGrantHolder | undefined,
  presentedNonce: unknown,
  requiredScope: TxnBiometricScope,
  deviceId: string | undefined,
  now: Date = new Date(),
  presentedAmount: number | null = null,
): GrantConsumption {
  const record = session?.txnBiometricGrant ?? null;
  if (session) session.txnBiometricGrant = null;

  if (!record || !record.hash) return { ok: false, reason: "absent" };

  const nonce = typeof presentedNonce === "string" ? presentedNonce.trim() : "";
  if (!nonce) return { ok: false, reason: "absent" };

  if (record.expiresAt <= now.getTime()) return { ok: false, reason: "expired" };

  if (!safeHashEquals(record.hash, hashTxnBiometricGrant(nonce))) {
    return { ok: false, reason: "mismatch" };
  }

  if (deviceId && record.deviceId && record.deviceId !== deviceId) {
    return { ok: false, reason: "mismatch" };
  }

  if (record.scope !== requiredScope) return { ok: false, reason: "scope" };

  const bound = record.amount ?? null;
  if (bound !== null) {
    const presented = normaliseGrantAmount(presentedAmount);
    if (presented === null || presented !== bound) return { ok: false, reason: "amount" };
  }

  return { ok: true, scope: record.scope };
}

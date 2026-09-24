import { createHash, randomBytes, timingSafeEqual } from "crypto";
import { eq, and, isNotNull } from "drizzle-orm";
import { users } from "@workspace/db";
import { db } from "./db";

export const BIOMETRIC_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;

const TOKEN_BYTES = 32;

export function hashBiometricToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function safeHashEquals(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
  } catch {
    return false;
  }
}

export interface IssuedBiometricToken {
  token: string;
  expiresAt: Date;
}

export async function issueBiometricToken(
  userId: string,
  deviceId: string,
  now: Date = new Date(),
): Promise<IssuedBiometricToken> {
  const token = randomBytes(TOKEN_BYTES).toString("hex");
  const expiresAt = new Date(now.getTime() + BIOMETRIC_TOKEN_TTL_MS);

  await db
    .update(users)
    .set({
      biometricTokenHash: hashBiometricToken(token),
      biometricTokenDeviceId: deviceId,
      biometricTokenExpiresAt: expiresAt,
      biometricTokenIssuedAt: now,
      updatedAt: now,
    })
    .where(eq(users.id, userId));

  return { token, expiresAt };
}

export type BiometricRedemption =
  | { ok: true; userId: string; rotated: IssuedBiometricToken }
  | { ok: false; reason: "invalid" | "expired" | "device_mismatch" | "not_enrolled" };

export async function redeemBiometricToken(
  presentedToken: string,
  deviceId: string,
  now: Date = new Date(),
): Promise<BiometricRedemption> {
  if (!presentedToken || !deviceId) return { ok: false, reason: "invalid" };

  const presentedHash = hashBiometricToken(presentedToken);

  const [row] = await db
    .select({
      id: users.id,
      hash: users.biometricTokenHash,
      deviceId: users.biometricTokenDeviceId,
      expiresAt: users.biometricTokenExpiresAt,
    })
    .from(users)
    .where(and(eq(users.biometricTokenHash, presentedHash), isNotNull(users.biometricTokenHash)));

  if (!row || !row.hash) return { ok: false, reason: "invalid" };

  if (!safeHashEquals(row.hash, presentedHash)) return { ok: false, reason: "invalid" };

  if (!row.deviceId || row.deviceId !== deviceId) {
    await revokeBiometricToken(row.id, now);
    return { ok: false, reason: "device_mismatch" };
  }

  if (!row.expiresAt || row.expiresAt.getTime() <= now.getTime()) {
    await revokeBiometricToken(row.id, now);
    return { ok: false, reason: "expired" };
  }

  const nextToken = randomBytes(TOKEN_BYTES).toString("hex");
  const nextExpiry = new Date(now.getTime() + BIOMETRIC_TOKEN_TTL_MS);

  const updated = await db
    .update(users)
    .set({
      biometricTokenHash: hashBiometricToken(nextToken),
      biometricTokenExpiresAt: nextExpiry,
      biometricTokenIssuedAt: now,
      updatedAt: now,
    })
    .where(and(eq(users.id, row.id), eq(users.biometricTokenHash, presentedHash)))
    .returning({ id: users.id });

  if (updated.length === 0) return { ok: false, reason: "invalid" };

  return { ok: true, userId: row.id, rotated: { token: nextToken, expiresAt: nextExpiry } };
}

export async function revokeBiometricToken(userId: string, now: Date = new Date()): Promise<void> {
  await db
    .update(users)
    .set({
      biometricTokenHash: null,
      biometricTokenDeviceId: null,
      biometricTokenExpiresAt: null,
      biometricTokenIssuedAt: null,
      updatedAt: now,
    })
    .where(eq(users.id, userId));
}

export async function biometricEnrolmentStatus(
  userId: string,
  now: Date = new Date(),
): Promise<{ enrolled: boolean; deviceId: string | null; expiresAt: Date | null }> {
  const [row] = await db
    .select({
      hash: users.biometricTokenHash,
      deviceId: users.biometricTokenDeviceId,
      expiresAt: users.biometricTokenExpiresAt,
    })
    .from(users)
    .where(eq(users.id, userId));

  const live = !!row?.hash && !!row.expiresAt && row.expiresAt.getTime() > now.getTime();
  return {
    enrolled: live,
    deviceId: live ? (row?.deviceId ?? null) : null,
    expiresAt: live ? (row?.expiresAt ?? null) : null,
  };
}

import { and, eq, isNull, sql } from "drizzle-orm";
import { refreshTokens } from "@workspace/db";

import { db, pool } from "./db.js";
import {
  REFRESH_TOKEN_TTL_MS,
  generateFamilyId,
  generateRefreshToken,
  hashRefreshToken,
} from "./bearerTokens.js";

export const MAX_LIVE_FAMILIES_PER_USER = 5;

export interface MintFamilyInput {
  userId: string;
  sessionId: string;
  deviceId?: string | null;
  clientKind?: string | null;
  deviceInfo?: string | null;
  ipAddress?: string | null;
}

export interface MintedRefreshToken {
  token: string;
  familyId: string;
  expiresAt: Date;
}

export async function createRefreshFamily(
  input: MintFamilyInput,
  now: Date = new Date(),
): Promise<MintedRefreshToken> {
  const token = generateRefreshToken();
  const familyId = generateFamilyId();
  const expiresAt = new Date(now.getTime() + REFRESH_TOKEN_TTL_MS);

  await db.insert(refreshTokens).values({
    familyId,
    tokenHash: hashRefreshToken(token),
    userId: input.userId,
    deviceId: input.deviceId ?? null,
    sessionId: input.sessionId,
    clientKind: input.clientKind ?? null,
    deviceInfo: input.deviceInfo ?? null,
    ipAddress: input.ipAddress ?? null,
    issuedAt: now,
    expiresAt,
    lastUsedAt: now,
  });

  await enforceFamilyCap(input.userId, familyId, now);

  return { token, familyId, expiresAt };
}

async function enforceFamilyCap(userId: string, keepFamilyId: string, now: Date): Promise<void> {
  try {
    const live = await db
      .selectDistinct({ familyId: refreshTokens.familyId, issuedAt: refreshTokens.issuedAt })
      .from(refreshTokens)
      .where(and(eq(refreshTokens.userId, userId), isNull(refreshTokens.revokedAt)));

    if (live.length <= MAX_LIVE_FAMILIES_PER_USER) return;

    const ordered = live
      .filter((f) => f.familyId !== keepFamilyId)
      .sort((a, b) => (a.issuedAt?.getTime() ?? 0) - (b.issuedAt?.getTime() ?? 0));

    const excess = live.length - MAX_LIVE_FAMILIES_PER_USER;
    for (const family of ordered.slice(0, excess)) {
      await revokeFamily(family.familyId, "family_cap_exceeded", now);
    }
  } catch (err) {
    console.warn("[BearerAuth] family cap enforcement failed", err);
  }
}

export type RotationFailure =
  | "unknown"
  | "expired"
  | "revoked"
  | "replayed"
  | "device_mismatch";

export type RotationResult =
  | {
      ok: true;
      userId: string;
      familyId: string;
      token: string;
      expiresAt: Date;
      previousSessionId: string | null;
      lastUsedAt: Date | null;
      deviceId: string | null;
      clientKind: string | null;
    }
  | { ok: false; reason: RotationFailure; familyId?: string };

export interface RotateInput {
  presentedToken: string;
  deviceId?: string | null;
  ipAddress?: string | null;
}

export async function rotateRefreshToken(
  input: RotateInput,
  now: Date = new Date(),
): Promise<RotationResult> {
  const presented = (input.presentedToken ?? "").trim();
  if (!presented) return { ok: false, reason: "unknown" };

  const presentedHash = hashRefreshToken(presented);
  const replacement = generateRefreshToken();
  const replacementHash = hashRefreshToken(replacement);

  const claimed = await db
    .update(refreshTokens)
    .set({ rotatedAt: now, replacedByHash: replacementHash, lastUsedAt: now })
    .where(
      and(
        eq(refreshTokens.tokenHash, presentedHash),
        isNull(refreshTokens.rotatedAt),
        isNull(refreshTokens.revokedAt),
      ),
    )
    .returning();

  const row = claimed[0];

  if (!row) {
    const [existing] = await db
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.tokenHash, presentedHash))
      .limit(1);

    if (!existing) return { ok: false, reason: "unknown" };

    if (existing.revokedAt) {
      return { ok: false, reason: "revoked", familyId: existing.familyId };
    }

    await revokeFamily(existing.familyId, "refresh_token_replayed", now);
    return { ok: false, reason: "replayed", familyId: existing.familyId };
  }

  if (row.expiresAt && row.expiresAt.getTime() <= now.getTime()) {
    return { ok: false, reason: "expired", familyId: row.familyId };
  }

  // A device-bound family needs the same X-Device-Id. Omitting the header must not skip the check.
  if (row.deviceId && input.deviceId !== row.deviceId) {
    await revokeFamily(row.familyId, "refresh_token_device_mismatch", now);
    return { ok: false, reason: "device_mismatch", familyId: row.familyId };
  }

  await db.insert(refreshTokens).values({
    familyId: row.familyId,
    tokenHash: replacementHash,
    userId: row.userId,
    deviceId: row.deviceId,
    sessionId: row.sessionId,
    clientKind: row.clientKind,
    deviceInfo: row.deviceInfo,
    ipAddress: input.ipAddress ?? row.ipAddress,
    issuedAt: now,
    expiresAt: new Date(now.getTime() + REFRESH_TOKEN_TTL_MS),
    lastUsedAt: now,
  });

  return {
    ok: true,
    userId: row.userId,
    familyId: row.familyId,
    token: replacement,
    expiresAt: new Date(now.getTime() + REFRESH_TOKEN_TTL_MS),
    previousSessionId: row.sessionId ?? null,
    lastUsedAt: row.issuedAt ?? null,
    deviceId: row.deviceId ?? null,
    clientKind: row.clientKind ?? null,
  };
}

export async function bindFamilySession(familyId: string, sessionId: string): Promise<void> {
  await db
    .update(refreshTokens)
    .set({ sessionId })
    .where(and(eq(refreshTokens.familyId, familyId), isNull(refreshTokens.revokedAt)));
}

export async function touchFamily(familyId: string, now: Date = new Date()): Promise<void> {
  try {
    await db
      .update(refreshTokens)
      .set({ lastUsedAt: now })
      .where(and(eq(refreshTokens.familyId, familyId), isNull(refreshTokens.rotatedAt)));
  } catch {
  }
}

export async function revokeFamily(
  familyId: string,
  reason: string,
  now: Date = new Date(),
): Promise<void> {
  if (!familyId) return;

  const revoked = await db
    .update(refreshTokens)
    .set({ revokedAt: now, revokedReason: reason })
    .where(and(eq(refreshTokens.familyId, familyId), isNull(refreshTokens.revokedAt)))
    .returning({ sessionId: refreshTokens.sessionId });

  const sessionIds = new Set(
    revoked.map((r) => r.sessionId).filter((s): s is string => typeof s === "string" && !!s),
  );
  for (const sessionId of sessionIds) {
    await destroySessionRow(sessionId);
  }
}

export async function revokeAllFamiliesForUser(
  userId: string,
  reason: string,
  now: Date = new Date(),
): Promise<number> {
  if (!userId) return 0;
  const revoked = await db
    .update(refreshTokens)
    .set({ revokedAt: now, revokedReason: reason })
    .where(and(eq(refreshTokens.userId, userId), isNull(refreshTokens.revokedAt)))
    .returning({ familyId: refreshTokens.familyId, sessionId: refreshTokens.sessionId });

  const sessionIds = new Set(
    revoked.map((r) => r.sessionId).filter((s): s is string => typeof s === "string" && !!s),
  );
  for (const sessionId of sessionIds) {
    await destroySessionRow(sessionId);
  }
  return new Set(revoked.map((r) => r.familyId)).size;
}

/**
 * Revoke all of a user's refresh families except the one bound to `keepSessionId`
 * (null keeps none). /api/auth/refresh can rebuild a session from a refresh token
 * alone, so deleting session rows is not enough to sign a mobile client out.
 */
export async function revokeFamiliesForUserExceptSession(
  userId: string,
  keepSessionId: string | null,
  reason: string,
  now: Date = new Date(),
): Promise<number> {
  if (!userId) return 0;
  if (!keepSessionId) return revokeAllFamiliesForUser(userId, reason, now);

  const revoked = await db
    .update(refreshTokens)
    .set({ revokedAt: now, revokedReason: reason })
    .where(
      and(
        eq(refreshTokens.userId, userId),
        isNull(refreshTokens.revokedAt),
        sql`(${refreshTokens.sessionId} IS NULL OR ${refreshTokens.sessionId} <> ${keepSessionId})`,
      ),
    )
    .returning({ familyId: refreshTokens.familyId, sessionId: refreshTokens.sessionId });

  const sessionIds = new Set(
    revoked
      .map((r) => r.sessionId)
      .filter((s): s is string => typeof s === "string" && !!s && s !== keepSessionId),
  );
  for (const sessionId of sessionIds) {
    await destroySessionRow(sessionId);
  }
  return new Set(revoked.map((r) => r.familyId)).size;
}

export async function revokeFamiliesForSession(
  sessionId: string,
  reason: string,
  now: Date = new Date(),
): Promise<void> {
  if (!sessionId) return;
  await db
    .update(refreshTokens)
    .set({ revokedAt: now, revokedReason: reason })
    .where(and(eq(refreshTokens.sessionId, sessionId), isNull(refreshTokens.revokedAt)));
}

export async function isFamilyLive(familyId: string): Promise<boolean> {
  if (!familyId) return false;
  const [row] = await db
    .select({ id: refreshTokens.id })
    .from(refreshTokens)
    .where(and(eq(refreshTokens.familyId, familyId), isNull(refreshTokens.revokedAt)))
    .limit(1);
  return !!row;
}

export async function destroySessionRow(sessionId: string): Promise<void> {
  try {
    if (typeof (pool as { query?: unknown })?.query !== "function") return;
    await pool.query(`DELETE FROM sessions WHERE sid = $1`, [sessionId]);
  } catch (err) {
    console.warn("[BearerAuth] could not destroy session row for revoked family", err);
  }
}

export async function listLiveFamilies(userId: string) {
  return db
    .select({
      familyId: refreshTokens.familyId,
      deviceId: refreshTokens.deviceId,
      deviceInfo: refreshTokens.deviceInfo,
      clientKind: refreshTokens.clientKind,
      issuedAt: refreshTokens.issuedAt,
      lastUsedAt: refreshTokens.lastUsedAt,
      expiresAt: refreshTokens.expiresAt,
    })
    .from(refreshTokens)
    .where(
      and(
        eq(refreshTokens.userId, userId),
        isNull(refreshTokens.revokedAt),
        isNull(refreshTokens.rotatedAt),
      ),
    )
    .orderBy(sql`${refreshTokens.lastUsedAt} DESC NULLS LAST`);
}

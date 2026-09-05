/**
 * Refresh-token families: minting, rotation, replay detection, revocation.
 *
 * This is the stateful half of mobile bearer auth. `bearerTokens.ts` holds the pure
 * half; everything that has to survive a restart or be revocable lives here.
 *
 * ## The rotation rule, and why it is one statement
 *
 * Every successful refresh retires the presented token and issues a new one. The
 * retirement and the issuance must be indivisible, because the alternative is a race
 * that hands out two live tokens from one lineage:
 *
 *     read row → still valid? → write new token → mark old as rotated
 *                         ↑ a second request reads here and also passes
 *
 * Both callers would then hold current tokens, and the family would have forked. So
 * the claim is a single conditional UPDATE — `WHERE token_hash = ? AND rotated_at IS
 * NULL` — and Postgres decides the winner. The loser gets zero rows and is answered
 * as a replay, which is the correct answer: from the server's side, a second
 * presentation of an already-spent token is exactly what a replay looks like.
 *
 * ## Why a replay revokes the whole family
 *
 * A spent token being presented again has two possible causes, and they are not
 * distinguishable from here:
 *
 *   1. The legitimate app refreshed, never received the response (dropped
 *      connection, backgrounded process, killed app), and retried with the only
 *      token it still has.
 *   2. Somebody copied the token off the device and is using it.
 *
 * In case 2, revoking only the presented token achieves nothing — whoever holds the
 * newer one keeps going. The theft is only containable by killing the lineage, so
 * that is what happens, and case 1 pays for it by signing in again. That trade is the
 * standard one and it is the right way round: an honest customer occasionally retypes
 * a password, while a thief loses access on their first use of a stale copy.
 *
 * This is why spent tokens are RETAINED (see migrate_refresh_tokens.ts). Deleting
 * them on rotation would make a replay indistinguishable from a token that never
 * existed, and the signal would be gone.
 *
 * ## Revocation reaches the access token too
 *
 * An access token is stateless and lives 15 minutes, so revoking a family cannot
 * invalidate one by signature. It does not need to: the token names an
 * express-session, and `revokeFamily` destroys that session row. The next request
 * hydrates nothing, `req.session.userId` is undefined, and the request is refused.
 * Revocation is therefore immediate in practice, not deferred by the token lifetime.
 */
import { and, eq, isNull, sql } from "drizzle-orm";
import { refreshTokens } from "@workspace/db";

import { db, pool } from "./db.js";
import {
  REFRESH_TOKEN_TTL_MS,
  generateFamilyId,
  generateRefreshToken,
  hashRefreshToken,
} from "./bearerTokens.js";

/**
 * How many live families one account may have.
 *
 * A family is a signed-in handset, and an account is permitted a handful. The cap
 * exists so a bug (or a client retrying `POST /api/auth/token` in a loop) cannot grow
 * this table without bound on one user id. When it is exceeded the OLDEST family is
 * revoked rather than the request refused — refusing would lock a customer out of a
 * new phone because of old rows, which is the wrong failure direction.
 */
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
  /** The raw token. Returned ONCE, never stored, never logged. */
  token: string;
  familyId: string;
  expiresAt: Date;
}

/**
 * Start a new family for a device that has just proved who it is.
 *
 * The caller MUST have authenticated the user already — this function takes the user
 * id on trust, exactly as `issueTxnBiometricToken` does, because it is also what
 * rotation calls.
 */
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

/**
 * Keep one account's live families under the cap by revoking its oldest.
 *
 * Best-effort: a failure here must never stop a legitimate sign-in, because the
 * consequence of an uncapped table is a housekeeping problem while the consequence of
 * a refused mint is a customer who cannot use their phone.
 */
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
      /** The replacement token. Returned once. */
      token: string;
      expiresAt: Date;
      /** The session the retired token spoke for, if it still names one. */
      previousSessionId: string | null;
      /**
       * When this family was last used. Seeds the step-up idle clock when the
       * session has to be rebuilt — see `establishBearerSession`.
       */
      lastUsedAt: Date | null;
      deviceId: string | null;
      clientKind: string | null;
    }
  | { ok: false; reason: RotationFailure; familyId?: string };

export interface RotateInput {
  presentedToken: string;
  /** The handset presenting it, from `X-Device-Id`. Checked when both sides have one. */
  deviceId?: string | null;
  ipAddress?: string | null;
}

/**
 * Spend a refresh token and issue its replacement.
 *
 * Never throws for an ordinary rejection — every "no" is a reason on the result, so a
 * caller cannot accidentally treat a failure as a success by catching too broadly.
 */
export async function rotateRefreshToken(
  input: RotateInput,
  now: Date = new Date(),
): Promise<RotationResult> {
  const presented = (input.presentedToken ?? "").trim();
  if (!presented) return { ok: false, reason: "unknown" };

  const presentedHash = hashRefreshToken(presented);
  const replacement = generateRefreshToken();
  const replacementHash = hashRefreshToken(replacement);

  /*
   * The atomic claim.
   *
   * One statement, so concurrent callers cannot both succeed: the first sets
   * `rotated_at`, the second matches zero rows. `revoked_at IS NULL` is in the
   * predicate rather than checked afterwards so a family revoked between the read
   * and the write cannot still be rotated.
   */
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
    /*
     * Nothing was claimable. Work out which "no" this is — the distinction decides
     * whether a family dies, so it is worth a second read.
     */
    const [existing] = await db
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.tokenHash, presentedHash))
      .limit(1);

    if (!existing) return { ok: false, reason: "unknown" };

    if (existing.revokedAt) {
      return { ok: false, reason: "revoked", familyId: existing.familyId };
    }

    /*
     * Already rotated: a replay, or an honest retry of a refresh whose response was
     * lost. Indistinguishable from here, and both are answered by killing the
     * lineage — see the module docblock.
     */
    await revokeFamily(existing.familyId, "refresh_token_replayed", now);
    return { ok: false, reason: "replayed", familyId: existing.familyId };
  }

  // Expiry is checked after the claim, so an expired token is still spent rather
  // than left presentable. It cannot be rotated again either way.
  if (row.expiresAt && row.expiresAt.getTime() <= now.getTime()) {
    return { ok: false, reason: "expired", familyId: row.familyId };
  }

  /*
   * Device binding.
   *
   * Enforced only when both sides have an id, matching the reasoning in
   * `consumeTxnBiometricGrant`: a client that cannot supply one must not silently
   * lose the ability to refresh, but when one IS supplied it has to agree. A
   * mismatch revokes the family — a refresh token being presented from a different
   * handset than it was minted for is the signature of a copied credential, not of
   * an ordinary client.
   */
  if (input.deviceId && row.deviceId && input.deviceId !== row.deviceId) {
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
    // The value from BEFORE this rotation stamped it, which is what the idle clock needs.
    lastUsedAt: row.issuedAt ?? null,
    deviceId: row.deviceId ?? null,
    clientKind: row.clientKind ?? null,
  };
}

/**
 * Point a family at the session it now speaks for.
 *
 * Called after a refresh has had to build a new session, so that revoking the family
 * later destroys the right row.
 */
export async function bindFamilySession(familyId: string, sessionId: string): Promise<void> {
  await db
    .update(refreshTokens)
    .set({ sessionId })
    .where(and(eq(refreshTokens.familyId, familyId), isNull(refreshTokens.revokedAt)));
}

/** Note that a family was used, so the idle clock survives a session rebuild. */
export async function touchFamily(familyId: string, now: Date = new Date()): Promise<void> {
  try {
    await db
      .update(refreshTokens)
      .set({ lastUsedAt: now })
      .where(and(eq(refreshTokens.familyId, familyId), isNull(refreshTokens.rotatedAt)));
  } catch {
    /* Activity bookkeeping must never fail a request. */
  }
}

/**
 * Revoke every token in a family, and destroy the session it speaks for.
 *
 * Both halves matter. Without the first, a stolen refresh token keeps minting access
 * tokens; without the second, the access token already issued keeps working until it
 * expires.
 */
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

/** Revoke every family belonging to a user. "Sign out everywhere". */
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
 * Revoke whatever family speaks for a given session.
 *
 * This is what makes `POST /api/auth/logout` mean the same thing for both clients. A
 * mobile sign-out that cleared the cookie but left the refresh token live would be a
 * sign-out in the UI only: the very next request would mint a new access token and
 * the customer would still be logged in.
 */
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

/** Whether a family is still live. Used by the bearer middleware's cheap guard. */
export async function isFamilyLive(familyId: string): Promise<boolean> {
  if (!familyId) return false;
  const [row] = await db
    .select({ id: refreshTokens.id })
    .from(refreshTokens)
    .where(and(eq(refreshTokens.familyId, familyId), isNull(refreshTokens.revokedAt)))
    .limit(1);
  return !!row;
}

/**
 * Delete an express-session row by id.
 *
 * Raw SQL because the `sessions` table belongs to `connect-pg-simple` and is not in
 * the Drizzle schema — it is created by the session store with `createTableIfMissing`,
 * so modelling it here would be declaring ownership this code does not have.
 *
 * Swallows every failure. A revocation that could not reach the session table has
 * still revoked the refresh family, which is the part that grants long-lived access;
 * the access token expires on its own within 15 minutes. Throwing here would turn a
 * partially-completed revocation into a failed request, and a caller that retried
 * would find the family already revoked and conclude nothing needed doing.
 */
export async function destroySessionRow(sessionId: string): Promise<void> {
  try {
    if (typeof (pool as { query?: unknown })?.query !== "function") return;
    await pool.query(`DELETE FROM sessions WHERE sid = $1`, [sessionId]);
  } catch (err) {
    console.warn("[BearerAuth] could not destroy session row for revoked family", err);
  }
}

/** Families for the "where you're signed in" surface. Never returns a digest. */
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

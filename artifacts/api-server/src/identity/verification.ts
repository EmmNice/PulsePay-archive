import { sql } from "drizzle-orm";

import { db } from "../db.js";
import { decryptPii } from "../piiCrypto.js";
import { logSecurityEvent } from "../securityTelemetry.js";
import { bytid, BytidError, bytidMatchThreshold, isBytidConfigured } from "./providers/bytid.js";

/*
 * PulsePay's one identity-verification service: "is this really the account holder?", answered with
 * a live selfie (bytID liveness: depth, colour flash, random prompts) matched against the photo on
 * the customer's OWN BVN/NIN record.
 *
 * Nobody opens it from Settings. PulsePay calls `requireVerification` when its own risk signals say
 * so — account recovery, a phone-number change, a sensitive security change, a sign-in that looks
 * wrong, a payment the fraud engine wants confirmed — and the app shows one "Quick face check" sheet
 * for all of them. Ordinary sign-ins and payments never see it.
 *
 * A PASSED challenge authorises ONE action (its `purpose`), ONCE, within PASS_TTL. Consuming it is a
 * single conditional UPDATE, so a result can't be replayed or spent on a different action, and a
 * provider liveness session can back at most one challenge (unique index).
 *
 * If face checks can't run for a customer (no verified BVN/NIN, provider off), `livenessAvailable`
 * is false and callers keep their existing protections instead of blocking the customer.
 */

export type VerificationReason =
  | "ACCOUNT_RECOVERY"
  | "SUSPICIOUS_SIGN_IN"
  | "NEW_DEVICE"
  | "PHONE_CHANGE"
  | "SENSITIVE_CHANGE"
  | "HIGH_RISK_TRANSACTION";

export const REASON_COPY: Record<VerificationReason, string> = {
  ACCOUNT_RECOVERY: "to unlock your account",
  SUSPICIOUS_SIGN_IN: "because this sign-in looked unusual",
  NEW_DEVICE: "because you signed in on a new phone",
  PHONE_CHANGE: "before we change your phone number",
  SENSITIVE_CHANGE: "before we change your security details",
  HIGH_RISK_TRANSACTION: "before this payment goes through",
};

export const CHALLENGE_TTL_MS = 30 * 60 * 1000;
export const PASS_TTL_MS = 15 * 60 * 1000;
export const MAX_ATTEMPTS = 3;
/** Failed challenges in 24 hours after which the account is flagged for review. */
export const FAILED_CHALLENGES_BEFORE_REVIEW = 3;

type Exec = { execute: (q: any) => Promise<any> };
const rowsOf = (r: any): any[] => (r?.rows ?? r ?? []) as any[];

export class VerificationError extends Error {
  constructor(readonly code: string, message: string, readonly status = 409) {
    super(message);
    this.name = "VerificationError";
  }
}

export interface Challenge {
  id: string;
  userId: string;
  reason: VerificationReason;
  purpose: string;
  status: string;
  attempts: number;
  maxAttempts: number;
  providerSessionId: string | null;
  expiresAt: string;
  passedAt: string | null;
  consumedAt: string | null;
  lastFailure: string | null;
}

function shape(r: any): Challenge {
  const iso = (v: any) => (v ? new Date(v).toISOString() : null);
  return {
    id: String(r.id),
    userId: String(r.user_id),
    reason: r.reason,
    purpose: r.purpose,
    status: r.status,
    attempts: Number(r.attempts ?? 0),
    maxAttempts: Number(r.max_attempts ?? MAX_ATTEMPTS),
    providerSessionId: r.provider_session_id ?? null,
    expiresAt: iso(r.expires_at)!,
    passedAt: iso(r.passed_at),
    consumedAt: iso(r.consumed_at),
    lastFailure: r.last_failure ?? null,
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The verified identity number a face can be matched against (BVN first, then NIN). */
export async function registryIdFor(userId: string, exec: Exec = db): Promise<{ kind: "bvn" | "nin"; number: string } | null> {
  const u = rowsOf(await exec.execute(sql`
    SELECT bvn_encrypted, bvn_verified, nin_encrypted, nin_verified FROM users WHERE id = ${userId}
  `))[0];
  if (!u) return null;
  try {
    if (u.bvn_verified && u.bvn_encrypted) return { kind: "bvn", number: decryptPii(String(u.bvn_encrypted)) };
    if (u.nin_verified && u.nin_encrypted) return { kind: "nin", number: decryptPii(String(u.nin_encrypted)) };
  } catch {
    return null;
  }
  return null;
}

/** Can PulsePay ask this customer for a face check right now? */
export async function livenessAvailable(userId: string): Promise<boolean> {
  if (!isBytidConfigured()) return false;
  return !!(await registryIdFor(userId).catch(() => null));
}

/*
 * ── The provider step, shared by every caller (challenges AND account recovery) ──────────────
 */

export interface FaceCheckOutcome {
  state: "PENDING" | "PASSED" | "FAILED";
  detail: string;
  score?: number;
  registry?: "bvn" | "nin";
  verificationId?: string;
}

/** Open a hosted liveness session. Returns the provider session id and the URL the customer opens. */
export async function openLivenessSession(reference: string, origin: string): Promise<{ sessionId: string; url: string; expiresAt: string | null }> {
  const s = await bytid.createLivenessSession({
    reference: reference.replace(/[^A-Za-z0-9._:-]/g, "").slice(0, 100),
    redirectUrl: `${origin.replace(/\/+$/, "")}/identity/liveness-return`,
  });
  if (!s.url) throw new VerificationError("LIVENESS_UNAVAILABLE", "The face check could not be opened.", 503);
  return { sessionId: s.id, url: s.url, expiresAt: s.expires_at ?? null };
}

/**
 * Read a liveness session from the provider (never from the client) and, once it has passed, match
 * that live face with the photo on the customer's own BVN/NIN record. The provider allows a passed
 * session to be used for one face match only.
 */
export async function checkLivenessAndFace(userId: string, sessionId: string, reference: string): Promise<FaceCheckOutcome> {
  const session = await bytid.getLivenessSession(sessionId);
  if (session.status === "pending") return { state: "PENDING", detail: "pending" };
  if (session.status !== "passed" || !session.usable_for_face_match) {
    return { state: "FAILED", detail: `liveness:${session.status}:${(session.reasons ?? []).join("|")}` };
  }
  const id = await registryIdFor(userId);
  if (!id) return { state: "FAILED", detail: "no_registry_id" };
  const match = await bytid.faceMatch({ kind: id.kind, idNumber: id.number, livenessSessionId: sessionId, reference: reference.slice(0, 100) });
  const fm = match.face_match;
  const score = fm?.score ?? 0;
  const flagged = match.duplicate_check?.status === "flagged";
  const ok = match.status === "verified" && fm?.status === "matched" && fm.liveness === "passed" && score >= bytidMatchThreshold() && !flagged;
  return {
    state: ok ? "PASSED" : "FAILED",
    detail: ok ? "matched" : `face:${match.status}:${fm?.status ?? "none"}:${score}${flagged ? ":flagged" : ""}`,
    score,
    registry: id.kind,
    verificationId: match.id,
  };
}

/*
 * ── Challenges ───────────────────────────────────────────────────────────────────────────────
 */

/**
 * Ask for a face check before `purpose` may proceed. Reuses an open challenge for the same purpose
 * (so retrying a request doesn't pile up checks) and refuses a new one while too many recent
 * challenges have failed.
 */
export async function requireVerification(
  userId: string,
  reason: VerificationReason,
  purpose: string,
  opts: { context?: Record<string, unknown>; sessionId?: string | null } = {},
): Promise<Challenge> {
  const p = purpose.slice(0, 200);
  await db.execute(sql`
    UPDATE identity_challenges SET status = 'EXPIRED'
     WHERE user_id = ${userId} AND status IN ('PENDING', 'PASSED') AND expires_at <= now()
  `);
  const open = rowsOf(await db.execute(sql`
    SELECT * FROM identity_challenges
     WHERE user_id = ${userId} AND purpose = ${p} AND expires_at > now()
       -- An unspent pass is only handed back to the session that earned it.
       AND (status = 'PENDING' OR (status = 'PASSED' AND session_id IS NOT DISTINCT FROM ${opts.sessionId ?? null}))
     ORDER BY created_at DESC LIMIT 1
  `))[0];
  if (open) return shape(open);
  const r = rowsOf(await db.execute(sql`
    INSERT INTO identity_challenges (user_id, reason, purpose, context, session_id, max_attempts, expires_at)
    VALUES (${userId}, ${reason}, ${p}, ${JSON.stringify(opts.context ?? {})}::jsonb, ${opts.sessionId ?? null}, ${MAX_ATTEMPTS},
            now() + (interval '1 millisecond' * ${CHALLENGE_TTL_MS}))
    RETURNING *
  `))[0];
  await logSecurityEvent("identity_verification_required", {
    userId,
    severity: reason === "HIGH_RISK_TRANSACTION" || reason === "SUSPICIOUS_SIGN_IN" ? "high" : "medium",
    details: `Face check required (${reason}) for ${p}`,
  }).catch(() => {});
  return shape(r);
}

export async function getChallenge(userId: string, id: string): Promise<Challenge | null> {
  if (!UUID.test(id)) return null;
  const r = rowsOf(await db.execute(sql`SELECT * FROM identity_challenges WHERE id = ${id}::uuid AND user_id = ${userId}`))[0];
  return r ? shape(r) : null;
}

/** Start (or restart, while attempts remain) the face check for a challenge. */
export async function startChallenge(userId: string, id: string, origin: string): Promise<{ url: string; expiresAt: string | null; attemptsLeft: number }> {
  const c = await getChallenge(userId, id);
  if (!c) throw new VerificationError("CHALLENGE_NOT_FOUND", "This check has finished. Try the action again.", 404);
  if (c.status !== "PENDING" || new Date(c.expiresAt).getTime() <= Date.now()) {
    throw new VerificationError("CHALLENGE_NOT_OPEN", "This check has finished. Try the action again.", 409);
  }
  if (c.attempts >= c.maxAttempts) throw new VerificationError("TOO_MANY_ATTEMPTS", "That was the last try for this check. Start the action again for a fresh check.", 429);
  if ((await recentFailures(userId)) >= FAILED_CHALLENGES_BEFORE_REVIEW) {
    throw new VerificationError("TOO_MANY_FAILED_CHECKS", "Face checks are paused for today after several didn't match. Try again tomorrow, in good light and facing the camera. Everything else in the app works as normal.", 429);
  }
  if (!(await livenessAvailable(userId))) {
    throw new VerificationError("LIVENESS_UNAVAILABLE", "The face check isn't available right now. Please try again shortly.", 503);
  }
  const s = await openLivenessSession(`ppidv_${id.replace(/-/g, "").slice(0, 16)}_${c.attempts + 1}`, origin);
  const updated = rowsOf(await db.execute(sql`
    UPDATE identity_challenges SET provider = 'bytid', provider_session_id = ${s.sessionId}, attempts = attempts + 1
     WHERE id = ${id}::uuid AND user_id = ${userId} AND status = 'PENDING' AND attempts < max_attempts
    RETURNING attempts, max_attempts
  `))[0];
  if (!updated) throw new VerificationError("CHALLENGE_NOT_OPEN", "This check has finished. Try the action again.", 409);
  return { url: s.url, expiresAt: s.expiresAt, attemptsLeft: Number(updated.max_attempts) - Number(updated.attempts) };
}

/**
 * Read the result. PENDING while the customer is still in the camera page; PASSED once the live face
 * matches their BVN/NIN photo. A failed try uses one attempt; the last one fails the challenge.
 */
export async function confirmChallenge(userId: string, id: string): Promise<Challenge & { outcome: FaceCheckOutcome["state"] }> {
  const c = await getChallenge(userId, id);
  if (!c) throw new VerificationError("CHALLENGE_NOT_FOUND", "This check has finished. Try the action again.", 404);
  if (c.status === "PASSED" || c.status === "CONSUMED") return { ...c, outcome: "PASSED" };
  if (c.status !== "PENDING") throw new VerificationError("CHALLENGE_NOT_OPEN", "This check has finished. Try the action again.", 409);
  if (!c.providerSessionId) throw new VerificationError("NOT_STARTED", "Take the face check first.", 409);

  let outcome: FaceCheckOutcome;
  try {
    outcome = await checkLivenessAndFace(userId, c.providerSessionId, `ppidvfm_${c.providerSessionId}`);
  } catch (e: any) {
    if (e instanceof BytidError && (e.code === "liveness_not_usable" || e.code === "duplicate_reference")) {
      outcome = { state: "FAILED", detail: `bytid:${e.code}` };
    } else {
      throw e;
    }
  }
  if (outcome.state === "PENDING") return { ...c, outcome: "PENDING" };

  if (outcome.state === "PASSED") {
    const r = rowsOf(await db.execute(sql`
      UPDATE identity_challenges SET status = 'PASSED', passed_at = now(), face_score = ${outcome.score ?? null},
             registry = ${outcome.registry ?? null},
             expires_at = now() + (interval '1 millisecond' * ${PASS_TTL_MS})
       WHERE id = ${id}::uuid AND user_id = ${userId} AND status = 'PENDING'
      RETURNING *
    `))[0];
    await logSecurityEvent("identity_verification_passed", {
      userId, severity: "low", details: `Face check passed (${c.reason}) score ${outcome.score} vs ${outcome.registry?.toUpperCase()} photo`,
    }).catch(() => {});
    return { ...shape(r ?? { ...c, status: "PASSED" }), outcome: "PASSED" };
  }

  // A failed try: the provider session is spent; the next try needs a new one.
  const finalFail = c.attempts >= c.maxAttempts;
  const r = rowsOf(await db.execute(sql`
    UPDATE identity_challenges SET provider_session_id = NULL, last_failure = ${outcome.detail.slice(0, 200)},
           status = CASE WHEN ${finalFail} THEN 'FAILED' ELSE status END
     WHERE id = ${id}::uuid AND user_id = ${userId} AND status = 'PENDING'
    RETURNING *
  `))[0];
  await logSecurityEvent("identity_verification_failed", {
    userId, severity: finalFail ? "high" : "medium",
    details: `Face check failed (${c.reason}) try ${c.attempts}/${c.maxAttempts}: ${outcome.detail}`,
  }).catch(() => {});
  if (finalFail) await escalateRepeatedFailures(userId);
  return { ...shape(r ?? c), outcome: "FAILED" };
}

/** Several failed challenges in a day: flag the account for the fraud team (no customer message). */
async function escalateRepeatedFailures(userId: string): Promise<void> {
  const n = Number(rowsOf(await db.execute(sql`
    SELECT count(*)::int AS n FROM identity_challenges
     WHERE user_id = ${userId} AND status = 'FAILED' AND created_at > now() - interval '24 hours'
  `))[0]?.n ?? 0);
  if (n < FAILED_CHALLENGES_BEFORE_REVIEW) return;
  await db.execute(sql`UPDATE users SET risk_rating = 'HIGH' WHERE id = ${userId} AND COALESCE(risk_rating, '') <> 'BLOCKED'`).catch(() => {});
  await logSecurityEvent("identity_verification_repeated_failures", {
    userId, severity: "critical", details: `${n} failed face checks in 24 hours; risk rating raised to HIGH for review`,
  }).catch(() => {});
}

/** Failed challenges in the last 24 hours (a new one is refused at this count). */
export async function recentFailures(userId: string): Promise<number> {
  return Number(rowsOf(await db.execute(sql`
    SELECT count(*)::int AS n FROM identity_challenges
     WHERE user_id = ${userId} AND status = 'FAILED' AND created_at > now() - interval '24 hours'
  `))[0]?.n ?? 0);
}

/**
 * Spend a PASSED challenge on the action it was raised for. True at most once; false for a wrong
 * customer, a different purpose, an expired pass, or one already used.
 */
export async function consumeChallenge(userId: string, id: string, purpose: string): Promise<boolean> {
  if (!UUID.test(id)) return false;
  const r = rowsOf(await db.execute(sql`
    UPDATE identity_challenges SET status = 'CONSUMED', consumed_at = now()
     WHERE id = ${id}::uuid AND user_id = ${userId} AND purpose = ${purpose.slice(0, 200)}
       AND status = 'PASSED' AND expires_at > now()
    RETURNING id
  `));
  return r.length > 0;
}

/** The body a protected route answers with when a face check is needed first. */
export function verificationRequiredBody(c: Challenge) {
  return {
    code: "IDENTITY_VERIFICATION_REQUIRED",
    challengeId: c.id,
    reason: c.reason,
    // PASSED: this exact action already has an unspent pass (e.g. the first retry failed on a spent
    // biometric PIN grant); the app re-sends with it instead of asking for another face check.
    status: c.status,
    message: `Quick face check ${REASON_COPY[c.reason]}. It takes about 20 seconds.`,
    expiresAt: c.expiresAt,
  };
}

export const CHALLENGE_HEADER = "x-identity-challenge";

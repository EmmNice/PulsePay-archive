import { sql } from "drizzle-orm";

import { db } from "../db.js";
import {
  liftSecurityRestrictionTx,
  readSecurityRestriction,
  recordIncidentEvent,
  unfreezeSecurityFrozenCards,
  type IncidentActor,
} from "./restriction.js";
import { logSecurityEvent } from "../securityTelemetry.js";

/*
 * Recovery from a security restriction. This is the only way a restriction is lifted; nothing
 * expires it.
 *
 * Self-service (Emergency Lock only): within one 30-minute request the customer proves the email
 * code, their password and a face check against their BVN/NIN record (SECURITY_RECOVERY). Refused
 * while a duress incident is active, since the coercer may still be present.
 * Support-assisted (any restriction): the customer gives the same proofs, then one staff member
 * reviews and a different one approves. A super admin (`security.manage`) may override the face
 * check with a named procedure and evidence, but cannot then approve. Email and password are never
 * overridden. Every step is logged to security_incident_events.
 */

export const SELF_SERVICE_TTL_MS = 30 * 60 * 1000;
export const ASSISTED_TTL_MS = 72 * 60 * 60 * 1000;
export const MAX_PASSWORD_FAILURES = 5;
export const OVERRIDE_PROCEDURES = ["IN_PERSON_ID_CHECK", "VIDEO_CALL_ID_CHECK", "NOTARISED_DECLARATION"] as const;
export type OverrideProcedure = (typeof OVERRIDE_PROCEDURES)[number];
export const MIN_OVERRIDE_EVIDENCE = 40;

type Exec = { execute: (q: any) => Promise<any> };
const rowsOf = (r: any): any[] => (r?.rows ?? r ?? []) as any[];

export class RecoveryError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 409,
  ) {
    super(message);
    this.name = "RecoveryError";
  }
}

export interface RecoveryRequest {
  id: string;
  userId: string;
  method: "SELF_SERVICE" | "SUPPORT_ASSISTED";
  status: string;
  emailVerifiedAt: string | null;
  passwordVerifiedAt: string | null;
  faceVerifiedAt: string | null;
  faceMethod: string | null;
  overrideProcedure: string | null;
  overrideBy: string | null;
  openedByStaff: string | null;
  openedReason: string | null;
  firstApprover: string | null;
  livenessProvider: string | null;
  livenessSessionId: string | null;
  firstApprovedAt: string | null;
  secondApprover: string | null;
  createdAt: string;
  expiresAt: string;
  completedAt: string | null;
}

function shape(r: any): RecoveryRequest {
  const iso = (v: any) => (v ? new Date(v).toISOString() : null);
  return {
    id: String(r.id),
    userId: String(r.user_id),
    method: r.method,
    status: r.status,
    emailVerifiedAt: iso(r.email_verified_at),
    passwordVerifiedAt: iso(r.password_verified_at),
    faceVerifiedAt: iso(r.face_verified_at),
    faceMethod: r.face_method ?? null,
    overrideProcedure: r.override_procedure ?? null,
    overrideBy: r.override_by ?? null,
    openedByStaff: r.opened_by_staff ?? null,
    openedReason: r.opened_reason ?? null,
    firstApprover: r.first_approver ?? null,
    livenessProvider: r.liveness_provider ?? null,
    livenessSessionId: r.liveness_session_id ?? null,
    firstApprovedAt: iso(r.first_approved_at),
    secondApprover: r.second_approver ?? null,
    createdAt: iso(r.created_at)!,
    expiresAt: iso(r.expires_at)!,
    completedAt: iso(r.completed_at),
  };
}

/** Identity proven: email and password always, and either a face match or a recorded override. */
export function proofsComplete(r: RecoveryRequest): boolean {
  return !!r.emailVerifiedAt && !!r.passwordVerifiedAt && (!!r.faceVerifiedAt || !!r.overrideProcedure);
}

export function nextStep(r: RecoveryRequest): "EMAIL" | "PASSWORD" | "FACE" | "AWAITING_SUPPORT" | "READY" {
  if (!r.emailVerifiedAt) return "EMAIL";
  if (!r.passwordVerifiedAt) return "PASSWORD";
  if (!r.faceVerifiedAt && !r.overrideProcedure) return "FACE";
  return r.method === "SELF_SERVICE" ? "READY" : "AWAITING_SUPPORT";
}

async function expireStale(exec: Exec, userId: string): Promise<void> {
  const expired = rowsOf(await exec.execute(sql`
    UPDATE security_recovery_requests SET status = 'EXPIRED'
     WHERE user_id = ${userId} AND status IN ('OPEN', 'AWAITING_SECOND_APPROVAL') AND expires_at <= now()
    RETURNING id
  `));
  for (const e of expired) {
    await recordIncidentEvent(exec, {
      userId,
      recoveryRequestId: String(e.id),
      event: "RECOVERY_EXPIRED",
      actor: { type: "SYSTEM", id: "security-recovery" },
    });
  }
}

/** The customer's open recovery request, if any (expired ones are closed first). */
export async function openRequestFor(userId: string): Promise<RecoveryRequest | null> {
  await expireStale(db, userId);
  const r = rowsOf(await db.execute(sql`
    SELECT * FROM security_recovery_requests
     WHERE user_id = ${userId} AND status IN ('OPEN', 'AWAITING_SECOND_APPROVAL')
     ORDER BY created_at DESC LIMIT 1
  `))[0];
  return r ? shape(r) : null;
}

export async function getRequest(id: string): Promise<RecoveryRequest | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const r = rowsOf(await db.execute(sql`SELECT * FROM security_recovery_requests WHERE id = ${id}::uuid`))[0];
  return r ? shape(r) : null;
}

export async function hasActiveDuressIncident(exec: Exec, userId: string): Promise<boolean> {
  const r = rowsOf(await exec.execute(sql`
    SELECT 1 FROM security_incidents WHERE user_id = ${userId} AND kind = 'DURESS' AND status = 'ACTIVE' LIMIT 1
  `));
  return r.length > 0;
}

/**
 * Start (or resume) a recovery from the customer's side. Only an Emergency Lock can be recovered
 * without support; a support-opened request is resumed whatever the restriction.
 *
 * An account under DURESS alone looks, from here, exactly like an unrestricted one (NOT_LOCKED).
 */
export async function startCustomerRecovery(userId: string, ip: string | null): Promise<RecoveryRequest> {
  const existing = await openRequestFor(userId);
  if (existing) return existing;

  const kind = await readSecurityRestriction(db, userId);
  if (kind !== "EMERGENCY_LOCK") {
    throw new RecoveryError("NOT_LOCKED", "Your account is not locked.", 409);
  }
  if (await hasActiveDuressIncident(db, userId)) {
    await recordIncidentEvent(db, {
      userId,
      event: "SELF_SERVICE_REFUSED",
      actor: { type: "CUSTOMER", id: userId },
      ip,
      details: { reason: "active duress incident" },
    });
    throw new RecoveryError(
      "SUPPORT_RECOVERY_REQUIRED",
      "For your safety, this account can only be unlocked with PulsePay support. Contact support@pulsepay.com.ng " +
        "or use in-app support, and we will verify your identity with you.",
      409,
    );
  }

  try {
    const r = rowsOf(await db.execute(sql`
      INSERT INTO security_recovery_requests (user_id, method, expires_at)
      VALUES (${userId}, 'SELF_SERVICE', now() + (interval '1 millisecond' * ${SELF_SERVICE_TTL_MS}))
      RETURNING *
    `))[0];
    const req = shape(r);
    await recordIncidentEvent(db, {
      userId,
      recoveryRequestId: req.id,
      event: "RECOVERY_STARTED",
      actor: { type: "CUSTOMER", id: userId },
      ip,
      details: { method: "SELF_SERVICE" },
    });
    return req;
  } catch (err: any) {
    // Two starts at once: the one-open-per-customer index lets one through; return that one.
    const again = await openRequestFor(userId);
    if (again) return again;
    throw err;
  }
}

export type Proof = "EMAIL" | "PASSWORD" | "FACE";

/** Record a proof the route has just verified. The request must be the customer's and still open. */
export async function recordProof(
  userId: string,
  requestId: string,
  proof: Proof,
  ctx: { ip: string | null; faceMethod?: string | null },
): Promise<RecoveryRequest> {
  if (!/^[0-9a-f-]{36}$/i.test(requestId)) throw new RecoveryError("RECOVERY_NOT_OPEN", "This recovery has expired or finished. Please start again.", 409);
  const column =
    proof === "EMAIL" ? sql`email_verified_at` : proof === "PASSWORD" ? sql`password_verified_at` : sql`face_verified_at`;
  const r = rowsOf(await db.execute(sql`
    UPDATE security_recovery_requests
       SET ${column} = now(),
           face_method = CASE WHEN ${proof} = 'FACE' THEN ${ctx.faceMethod ?? null} ELSE face_method END
     WHERE id = ${requestId}::uuid AND user_id = ${userId} AND status = 'OPEN' AND expires_at > now()
    RETURNING *
  `))[0];
  if (!r) throw new RecoveryError("RECOVERY_NOT_OPEN", "This recovery has expired or finished. Please start again.", 409);
  await recordIncidentEvent(db, {
    userId,
    recoveryRequestId: requestId,
    event: `PROOF_${proof}_PASSED`,
    actor: { type: "CUSTOMER", id: userId },
    ip: ctx.ip,
    details: proof === "FACE" ? { method: ctx.faceMethod ?? null } : {},
  });
  return shape(r);
}

/** A failed proof goes on the trail. Too many wrong passwords close the request. */
export async function recordProofFailure(
  userId: string,
  requestId: string,
  proof: Proof,
  ctx: { ip: string | null; detail?: string },
): Promise<{ closed: boolean }> {
  let closed = false;
  if (proof === "PASSWORD") {
    const r = rowsOf(await db.execute(sql`
      UPDATE security_recovery_requests
         SET password_failures = password_failures + 1,
             status = CASE WHEN password_failures + 1 >= ${MAX_PASSWORD_FAILURES} THEN 'CANCELLED' ELSE status END
       WHERE id = ${requestId}::uuid AND user_id = ${userId} AND status = 'OPEN'
      RETURNING status
    `))[0];
    closed = r?.status === "CANCELLED";
  }
  await recordIncidentEvent(db, {
    userId,
    recoveryRequestId: requestId,
    event: `PROOF_${proof}_FAILED`,
    actor: { type: "CUSTOMER", id: userId },
    ip: ctx.ip,
    details: { detail: ctx.detail ?? null, closed },
  });
  return { closed };
}

async function lockRequestTx(tx: Exec, requestId: string): Promise<RecoveryRequest> {
  if (!/^[0-9a-f-]{36}$/i.test(requestId)) throw new RecoveryError("RECOVERY_NOT_FOUND", "Recovery request not found.", 404);
  const r = rowsOf(await tx.execute(sql`SELECT * FROM security_recovery_requests WHERE id = ${requestId}::uuid FOR UPDATE`))[0];
  if (!r) throw new RecoveryError("RECOVERY_NOT_FOUND", "Recovery request not found.", 404);
  const req = shape(r);
  if (new Date(req.expiresAt).getTime() <= Date.now() && ["OPEN", "AWAITING_SECOND_APPROVAL"].includes(req.status)) {
    throw new RecoveryError("RECOVERY_EXPIRED", "This recovery request has expired.", 409);
  }
  return req;
}

async function finishLift(userId: string, requestId: string, actor: IncidentActor, ip: string | null): Promise<{ cardsUnfrozen: number; cardsFailed: number }> {
  const cards = await unfreezeSecurityFrozenCards(userId).catch((err) => {
    console.error(`[SecurityRecovery] card unfreeze after recovery failed for ${userId}: ${err?.message ?? err}`);
    return { unfrozen: 0, failed: -1 };
  });
  await recordIncidentEvent(db, {
    userId,
    recoveryRequestId: requestId,
    event: "CARDS_RESTORED",
    actor: { type: "SYSTEM", id: "security-recovery" },
    details: cards,
  });
  await logSecurityEvent("security_restriction_lifted", {
    userId,
    ipAddress: ip,
    details: `Security restriction lifted by recovery ${requestId} (${actor.type}${actor.name ? ` ${actor.name}` : ""}); ` +
      `${cards.unfrozen} card(s) unfrozen${cards.failed ? `, ${cards.failed} failed` : ""}. New transaction PIN required.`,
  }).catch(() => {});
  return { cardsUnfrozen: cards.unfrozen, cardsFailed: cards.failed };
}

/** Self-service: lift an Emergency Lock once every proof is in. */
export async function completeSelfService(userId: string, requestId: string, ip: string | null) {
  await db.transaction(async (tx) => {
    const req = await lockRequestTx(tx, requestId);
    if (req.userId !== userId || req.method !== "SELF_SERVICE") {
      throw new RecoveryError("RECOVERY_NOT_FOUND", "Recovery request not found.", 404);
    }
    if (req.status !== "OPEN") throw new RecoveryError("RECOVERY_NOT_OPEN", "This recovery has already finished.", 409);
    if (!req.emailVerifiedAt || !req.passwordVerifiedAt || !req.faceVerifiedAt) {
      throw new RecoveryError("RECOVERY_INCOMPLETE", "Finish every verification step first.", 409);
    }
    // Re-checked under the request lock: a duress incident may have started since the request did.
    if (await hasActiveDuressIncident(tx, userId)) {
      throw new RecoveryError("SUPPORT_RECOVERY_REQUIRED", "For your safety, this account can only be unlocked with PulsePay support.", 409);
    }
    await liftSecurityRestrictionTx(tx, { userId, recoveryRequestId: requestId, actor: { type: "CUSTOMER", id: userId }, ip });
    await tx.execute(sql`UPDATE security_recovery_requests SET status = 'COMPLETED', completed_at = now() WHERE id = ${requestId}::uuid`);
  });
  return finishLift(userId, requestId, { type: "CUSTOMER", id: userId }, ip);
}

/*
 * ── Unlocking an Emergency Lock from the login screen ────────────────────────────────────────────
 *
 * The customer signs in with their password (any device); because the account is locked, the login
 * route opens (or resumes) a recovery request here with the password already proven, and asks for a
 * live face check against the photo on their verified BVN/NIN record. A pass lifts the lock and the
 * sign-in completes. Password alone never lifts it, and nothing lifts it by time.
 */
export const LOGIN_FACE_ATTEMPTS = 3;

export type LockedSignIn =
  | { kind: "FACE"; request: RecoveryRequest; attemptsLeft: number }
  | { kind: "SUPPORT"; reason: "duress" | "no_face_reference" | "assisted_open"; request: RecoveryRequest | null };

/** Failed face checks on this request (each one is on the incident trail). */
export async function faceFailuresFor(exec: Exec, requestId: string): Promise<number> {
  const r = rowsOf(await exec.execute(sql`
    SELECT count(*)::int AS n FROM security_incident_events
     WHERE recovery_request_id = ${requestId}::uuid AND event = 'PROOF_FACE_FAILED'
  `))[0];
  return Number(r?.n ?? 0);
}

export async function beginLockedSignIn(
  userId: string,
  ip: string | null,
  opts: { faceAvailable: boolean },
): Promise<LockedSignIn> {
  const actor = { type: "CUSTOMER" as const, id: userId };
  if (await hasActiveDuressIncident(db, userId)) {
    await recordIncidentEvent(db, { userId, event: "LOGIN_SUPPORT_RECOVERY_REQUIRED", actor, ip, details: { reason: "duress" } });
    return { kind: "SUPPORT", reason: "duress", request: null };
  }
  const existing = await openRequestFor(userId);
  if (existing?.method === "SUPPORT_ASSISTED") {
    // Support is already verifying them; the password they just entered is part of that proof.
    const updated = existing.passwordVerifiedAt ? existing : await recordProof(userId, existing.id, "PASSWORD", { ip }).catch(() => existing);
    await recordIncidentEvent(db, { userId, recoveryRequestId: existing.id, event: "LOGIN_SUPPORT_RECOVERY_REQUIRED", actor, ip, details: { reason: "assisted_open" } });
    return { kind: "SUPPORT", reason: "assisted_open", request: updated };
  }
  if (!opts.faceAvailable) {
    await recordIncidentEvent(db, { userId, event: "LOGIN_SUPPORT_RECOVERY_REQUIRED", actor, ip, details: { reason: "no_face_reference" } });
    return { kind: "SUPPORT", reason: "no_face_reference", request: null };
  }
  let request = existing;
  if (!request) {
    const r = rowsOf(await db.execute(sql`
      INSERT INTO security_recovery_requests (user_id, method, expires_at)
      VALUES (${userId}, 'SELF_SERVICE', now() + (interval '1 millisecond' * ${SELF_SERVICE_TTL_MS}))
      RETURNING *
    `))[0];
    request = shape(r);
    await recordIncidentEvent(db, { userId, recoveryRequestId: request.id, event: "RECOVERY_STARTED", actor, ip, details: { method: "SELF_SERVICE", via: "login" } });
  }
  request = await recordProof(userId, request.id, "PASSWORD", { ip });
  await recordIncidentEvent(db, { userId, recoveryRequestId: request.id, event: "LOGIN_FACE_CHECK_REQUIRED", actor, ip });
  const attemptsLeft = Math.max(0, LOGIN_FACE_ATTEMPTS - (await faceFailuresFor(db, request.id)));
  return { kind: "FACE", request, attemptsLeft };
}

/** After a failed face check: the request closes once every try is used (the account stays locked). */
export async function closeAfterFaceFailures(userId: string, requestId: string, ip: string | null): Promise<{ attemptsLeft: number; closed: boolean }> {
  const failures = await faceFailuresFor(db, requestId);
  const attemptsLeft = Math.max(0, LOGIN_FACE_ATTEMPTS - failures);
  if (attemptsLeft > 0) return { attemptsLeft, closed: false };
  const r = rowsOf(await db.execute(sql`
    UPDATE security_recovery_requests SET status = 'CANCELLED'
     WHERE id = ${requestId}::uuid AND user_id = ${userId} AND status = 'OPEN'
    RETURNING id
  `));
  if (r.length) {
    await recordIncidentEvent(db, {
      userId, recoveryRequestId: requestId, event: "RECOVERY_CANCELLED",
      actor: { type: "SYSTEM", id: "security-recovery" }, ip, details: { reason: "face check failed too many times" },
    });
  }
  return { attemptsLeft: 0, closed: true };
}

/** Password (at sign-in) + a passed face check: lift the Emergency Lock. */
export async function completeLockedSignIn(userId: string, requestId: string, ip: string | null) {
  await db.transaction(async (tx) => {
    const req = await lockRequestTx(tx, requestId);
    if (req.userId !== userId || req.method !== "SELF_SERVICE") {
      throw new RecoveryError("RECOVERY_NOT_FOUND", "Recovery request not found.", 404);
    }
    if (req.status !== "OPEN") throw new RecoveryError("RECOVERY_NOT_OPEN", "This check has finished. Sign in again.", 409);
    if (!req.passwordVerifiedAt || !req.faceVerifiedAt) {
      throw new RecoveryError("RECOVERY_INCOMPLETE", "Finish the face check first.", 409);
    }
    if (await hasActiveDuressIncident(tx, userId)) {
      throw new RecoveryError("SUPPORT_RECOVERY_REQUIRED", "For your safety, this account can only be unlocked with PulsePay support.", 409);
    }
    await liftSecurityRestrictionTx(tx, { userId, recoveryRequestId: requestId, actor: { type: "CUSTOMER", id: userId }, ip });
    await tx.execute(sql`UPDATE security_recovery_requests SET status = 'COMPLETED', completed_at = now() WHERE id = ${requestId}::uuid`);
    await recordIncidentEvent(tx, { userId, recoveryRequestId: requestId, event: "UNLOCKED_AT_SIGN_IN", actor: { type: "CUSTOMER", id: userId }, ip });
  });
  return finishLift(userId, requestId, { type: "CUSTOMER", id: userId }, ip);
}

export interface StaffRef {
  id: string;
  name: string | null;
  staffId: string | null;
  email: string | null;
}

const staffActor = (s: StaffRef): IncidentActor => ({ type: "STAFF", id: s.id, name: [s.name, s.staffId].filter(Boolean).join(" · ") || null });

async function refuseSelfTarget(exec: Exec, userId: string, staff: StaffRef): Promise<void> {
  const u = rowsOf(await exec.execute(sql`SELECT email FROM users WHERE id = ${userId}`))[0];
  if (!u) throw new RecoveryError("CUSTOMER_NOT_FOUND", "Customer not found.", 404);
  if (staff.email && u.email && String(u.email).trim().toLowerCase() === staff.email.trim().toLowerCase()) {
    throw new RecoveryError("SELF_RECOVERY_REFUSED", "You cannot act on recovery for your own customer account.", 403);
  }
}

/** Staff open an assisted recovery after speaking with the customer. Closes any self-service one. */
export async function openAssistedRecovery(userId: string, staff: StaffRef, reason: string, ip: string | null): Promise<RecoveryRequest> {
  await refuseSelfTarget(db, userId, staff);
  const kind = await readSecurityRestriction(db, userId);
  if (!kind) throw new RecoveryError("NOT_RESTRICTED", "This customer has no active security restriction.", 409);
  return await db.transaction(async (tx) => {
    await expireStale(tx, userId);
    const open = rowsOf(await tx.execute(sql`
      SELECT id, method FROM security_recovery_requests
       WHERE user_id = ${userId} AND status IN ('OPEN', 'AWAITING_SECOND_APPROVAL') FOR UPDATE
    `))[0];
    if (open?.method === "SUPPORT_ASSISTED") {
      throw new RecoveryError("RECOVERY_ALREADY_OPEN", "An assisted recovery is already open for this customer.", 409);
    }
    if (open) {
      await tx.execute(sql`UPDATE security_recovery_requests SET status = 'CANCELLED' WHERE id = ${open.id}::uuid`);
      await recordIncidentEvent(tx, {
        userId,
        recoveryRequestId: String(open.id),
        event: "RECOVERY_CANCELLED",
        actor: staffActor(staff),
        ip,
        details: { reason: "replaced by assisted recovery" },
      });
    }
    const r = rowsOf(await tx.execute(sql`
      INSERT INTO security_recovery_requests (user_id, method, opened_by_staff, opened_reason, expires_at)
      VALUES (${userId}, 'SUPPORT_ASSISTED', ${staff.id}, ${reason}, now() + (interval '1 millisecond' * ${ASSISTED_TTL_MS}))
      RETURNING *
    `))[0];
    const req = shape(r);
    await recordIncidentEvent(tx, {
      userId,
      recoveryRequestId: req.id,
      event: "RECOVERY_OPENED_BY_STAFF",
      actor: staffActor(staff),
      ip,
      details: { reason, restriction: kind },
    });
    return req;
  });
}

/** Super admin records an audited identity procedure in place of the face check. */
export async function overrideFaceCheck(
  requestId: string,
  staff: StaffRef,
  procedure: string,
  evidence: string,
  ip: string | null,
): Promise<RecoveryRequest> {
  if (!(OVERRIDE_PROCEDURES as readonly string[]).includes(procedure)) {
    throw new RecoveryError("INVALID_PROCEDURE", `Procedure must be one of ${OVERRIDE_PROCEDURES.join(", ")}.`, 400);
  }
  const ev = String(evidence ?? "").trim();
  if (ev.length < MIN_OVERRIDE_EVIDENCE) {
    throw new RecoveryError("EVIDENCE_REQUIRED", `Describe the evidence checked (at least ${MIN_OVERRIDE_EVIDENCE} characters).`, 400);
  }
  return await db.transaction(async (tx) => {
    const req = await lockRequestTx(tx, requestId);
    await refuseSelfTarget(tx, req.userId, staff);
    if (req.method !== "SUPPORT_ASSISTED" || req.status !== "OPEN") {
      throw new RecoveryError("RECOVERY_NOT_OPEN", "Only an open assisted recovery can take an override.", 409);
    }
    if (req.faceVerifiedAt) throw new RecoveryError("FACE_ALREADY_VERIFIED", "The customer has already passed the face check.", 409);
    const r = rowsOf(await tx.execute(sql`
      UPDATE security_recovery_requests
         SET override_procedure = ${procedure}, override_evidence = ${ev.slice(0, 4000)}, override_by = ${staff.id}, override_at = now(),
             face_method = ${`OVERRIDE:${procedure}`}
       WHERE id = ${requestId}::uuid RETURNING *
    `))[0];
    await recordIncidentEvent(tx, {
      userId: req.userId,
      recoveryRequestId: requestId,
      event: "FACE_CHECK_OVERRIDDEN",
      actor: staffActor(staff),
      ip,
      details: { procedure, evidence: ev.slice(0, 4000) },
    });
    return shape(r);
  });
}

/** First approval (or rejection) of an assisted recovery. */
export async function reviewAssistedRecovery(
  requestId: string,
  staff: StaffRef,
  decision: "approve" | "reject",
  note: string,
  ip: string | null,
): Promise<RecoveryRequest> {
  return await db.transaction(async (tx) => {
    const req = await lockRequestTx(tx, requestId);
    await refuseSelfTarget(tx, req.userId, staff);
    if (req.method !== "SUPPORT_ASSISTED") throw new RecoveryError("RECOVERY_NOT_ASSISTED", "This is not an assisted recovery.", 409);
    if (decision === "reject") {
      if (!["OPEN", "AWAITING_SECOND_APPROVAL"].includes(req.status)) {
        throw new RecoveryError("RECOVERY_NOT_OPEN", "This recovery has already finished.", 409);
      }
      const r = rowsOf(await tx.execute(sql`
        UPDATE security_recovery_requests SET status = 'REJECTED', rejected_by = ${staff.id}, rejected_reason = ${note}
         WHERE id = ${requestId}::uuid RETURNING *
      `))[0];
      await recordIncidentEvent(tx, { userId: req.userId, recoveryRequestId: requestId, event: "RECOVERY_REJECTED", actor: staffActor(staff), ip, details: { note } });
      return shape(r);
    }
    if (req.status !== "OPEN") throw new RecoveryError("RECOVERY_NOT_OPEN", "This recovery is not waiting for a first review.", 409);
    if (!proofsComplete(req)) {
      throw new RecoveryError("IDENTITY_NOT_VERIFIED", "The customer has not finished identity verification (email, password and face check, or a recorded override).", 409);
    }
    if (req.overrideBy && req.overrideBy === staff.id) {
      throw new RecoveryError("OVERRIDER_CANNOT_APPROVE", "The staff member who recorded the override cannot approve this recovery.", 403);
    }
    const r = rowsOf(await tx.execute(sql`
      UPDATE security_recovery_requests
         SET status = 'AWAITING_SECOND_APPROVAL', first_approver = ${staff.id}, first_approved_at = now(), first_approver_note = ${note}
       WHERE id = ${requestId}::uuid RETURNING *
    `))[0];
    await recordIncidentEvent(tx, { userId: req.userId, recoveryRequestId: requestId, event: "RECOVERY_FIRST_APPROVAL", actor: staffActor(staff), ip, details: { note } });
    return shape(r);
  });
}

/** Second approval by a different staff member. Only this lifts an assisted recovery. */
export async function secondApproveAssistedRecovery(requestId: string, staff: StaffRef, ip: string | null) {
  const userId = await db.transaction(async (tx) => {
    const req = await lockRequestTx(tx, requestId);
    await refuseSelfTarget(tx, req.userId, staff);
    if (req.method !== "SUPPORT_ASSISTED" || req.status !== "AWAITING_SECOND_APPROVAL") {
      throw new RecoveryError("RECOVERY_NOT_AWAITING_APPROVAL", "This recovery is not waiting for a second approval.", 409);
    }
    if (req.firstApprover === staff.id) {
      throw new RecoveryError("SECOND_APPROVER_MUST_DIFFER", "A different staff member must give the second approval.", 403);
    }
    if (req.overrideBy && req.overrideBy === staff.id) {
      throw new RecoveryError("OVERRIDER_CANNOT_APPROVE", "The staff member who recorded the override cannot approve this recovery.", 403);
    }
    if (!proofsComplete(req)) throw new RecoveryError("IDENTITY_NOT_VERIFIED", "Identity verification is incomplete.", 409);
    await liftSecurityRestrictionTx(tx, { userId: req.userId, recoveryRequestId: requestId, actor: staffActor(staff), ip });
    await tx.execute(sql`
      UPDATE security_recovery_requests SET status = 'COMPLETED', second_approver = ${staff.id}, second_approved_at = now(), completed_at = now()
       WHERE id = ${requestId}::uuid
    `);
    await recordIncidentEvent(tx, { userId: req.userId, recoveryRequestId: requestId, event: "RECOVERY_SECOND_APPROVAL", actor: staffActor(staff), ip });
    return req.userId;
  });
  return finishLift(userId, requestId, staffActor(staff), ip);
}

/** The customer cancels their own open self-service request. */
export async function cancelCustomerRecovery(userId: string, requestId: string, ip: string | null): Promise<void> {
  if (!/^[0-9a-f-]{36}$/i.test(requestId)) return;
  const r = rowsOf(await db.execute(sql`
    UPDATE security_recovery_requests SET status = 'CANCELLED'
     WHERE id = ${requestId}::uuid AND user_id = ${userId} AND method = 'SELF_SERVICE' AND status = 'OPEN'
    RETURNING id
  `))[0];
  if (r) await recordIncidentEvent(db, { userId, recoveryRequestId: requestId, event: "RECOVERY_CANCELLED", actor: { type: "CUSTOMER", id: userId }, ip });
}

/** Remember (or clear) the provider liveness session opened for an open request. */
export async function setLivenessSession(
  userId: string,
  requestId: string,
  provider: string | null,
  sessionId: string | null,
): Promise<boolean> {
  if (!/^[0-9a-f-]{36}$/i.test(requestId)) return false;
  const r = rowsOf(await db.execute(sql`
    UPDATE security_recovery_requests SET liveness_provider = ${provider}, liveness_session_id = ${sessionId}
     WHERE id = ${requestId}::uuid AND user_id = ${userId} AND status = 'OPEN' AND expires_at > now()
    RETURNING id
  `));
  return r.length > 0;
}

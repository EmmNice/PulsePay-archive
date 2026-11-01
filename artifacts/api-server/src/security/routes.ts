import bcrypt from "bcryptjs";
import { sql } from "drizzle-orm";
import type { Express } from "express";

import { db } from "../db.js";
import { FacialVerificationService } from "../biometrics/index.js";
import { issueCode, maskEmail, verifyCode } from "../contactVerification.js";
import { smsDeliverable } from "../sms.js";
import { lockedSignInLimiter } from "../security.js";
import { PIN_COLLISION_MESSAGE, verifyTransferPin } from "../pin.js";
import { pinContextOf } from "../pinGate.js";
import { getClientIp } from "../securityTelemetry.js";
import { staffActorOf } from "../staff/staffActor.js";
import { LEGACY_SESSION_COOKIE, USER_SESSION_COOKIE } from "../integrations/auth/oidcAuth.js";
import { DURESS_COVER, EMERGENCY_LOCK_MESSAGE, parseRestriction } from "./policy.js";
import {
  cancelCustomerRecovery,
  closeAfterFaceFailures,
  completeLockedSignIn,
  completeSelfService,
  getRequest,
  hasActiveDuressIncident,
  nextStep,
  openAssistedRecovery,
  openRequestFor,
  overrideFaceCheck,
  proofsComplete,
  RecoveryError,
  recordProof,
  recordProofFailure,
  setLivenessSession,
  reviewAssistedRecovery,
  secondApproveAssistedRecovery,
  startCustomerRecovery,
  OVERRIDE_PROCEDURES,
  type RecoveryRequest,
  type StaffRef,
} from "./recovery.js";
import { activateSecurityRestriction, liftSecurityRestrictionTx, readSecurityRestriction, recordIncidentEvent, unfreezeSecurityFrozenCards } from "./restriction.js";
import { captureUrl } from "../identity/identityRoutes.js";
import { completeSession, FacialFlowError } from "../identity/facialEnrollmentService.js";
import { BytidError, isBytidConfigured } from "../identity/providers/bytid.js";
import { checkLivenessAndFace, livenessAvailable, openLivenessSession, registryIdFor as centralRegistryIdFor } from "../identity/verification.js";
import {
  consumeRecoveryProof,
  getRecoveryReadiness,
  RecoveryNotAvailableError,
  startRecoveryFaceCheck,
} from "../identity/recoveryHooks.js";

type Mw = (req: any, res: any, next: any) => unknown;

export interface SecurityRouteDeps {
  isAuthenticated: Mw;
  getUserId: (req: any) => string;
  requirePermission: (permission: any) => Mw;
  isAdmin: Mw;
  limiter: Mw;
  auditLog: (req: any, action: string, targetType?: string, targetId?: string, details?: any) => Promise<unknown>;
  /** Public origin of the customer web app, where the liveness capture page is served. */
  publicOrigin?: () => string;
}

const rowsOf = (r: any): any[] => (r?.rows ?? r ?? []) as any[];

function sendError(res: any, err: any, fallback: string): void {
  if (err instanceof RecoveryError) {
    res.status(err.status).json({ code: err.code, message: err.message });
    return;
  }
  console.error(`[Security] ${fallback}: ${err?.message ?? err}`);
  res.status(500).json({ message: fallback });
}

function staffOf(req: any): StaffRef | null {
  const a = staffActorOf(req);
  if (!a) return null;
  return { id: a.id, name: a.name, staffId: a.staffId, email: a.email };
}

/*
 * Which face check a recovery uses, best first:
 *
 *   LIVENESS (bytid)     bytID hosted liveness check, then that live face matched against the photo
 *                        on the customer's own BVN/NIN record. No enrolment, no cooling-off.
 *   LIVENESS (identity)  Identity system (src/identity/): a live selfie compared with the face the
 *                        customer enrolled at least 72 hours earlier. Single-use proof.
 *   IDENTITY_PHOTO       9PSB FACIAL: a selfie matched against the BVN/NIN record. No liveness check.
 *
 * Neither is the only factor: the email code and the account password always come first.
 */
export type FaceCheckMethod = "LIVENESS" | "IDENTITY_PHOTO";
export type FaceCheckProvider = "bytid" | "identity" | "9psb";

/** The verified identity number the face is matched against: the central service's answer. */
export const registryIdFor = (userId: string) => centralRegistryIdFor(userId);

export async function faceCheckFor(
  userId: string,
): Promise<{ method: FaceCheckMethod | null; provider: FaceCheckProvider | null; livenessFrom: string | null }> {
  if (isBytidConfigured() && (await registryIdFor(userId).catch(() => null))) {
    return { method: "LIVENESS", provider: "bytid", livenessFrom: null };
  }
  const readiness = await getRecoveryReadiness(userId).catch(() => null);
  if (readiness?.faceRecoveryAvailable) return { method: "LIVENESS", provider: "identity", livenessFrom: null };
  const from = readiness?.usableForRecoveryFrom?.toISOString() ?? null;
  if (await FacialVerificationService.canVerify(userId).catch(() => false)) {
    return { method: "IDENTITY_PHOTO", provider: "9psb", livenessFrom: from };
  }
  return { method: null, provider: null, livenessFrom: from };
}

/** What the customer's app may show of a recovery request. */
function customerView(r: RecoveryRequest | null, face: { method: FaceCheckMethod | null; provider?: FaceCheckProvider | null; livenessFrom?: string | null } | boolean) {
  const f = typeof face === "boolean" ? { method: face ? ("IDENTITY_PHOTO" as const) : null, livenessFrom: null } : face;
  if (!r) return null;
  return {
    id: r.id,
    method: r.method,
    status: r.status,
    nextStep: nextStep(r),
    emailVerified: !!r.emailVerifiedAt,
    passwordVerified: !!r.passwordVerifiedAt,
    faceVerified: !!r.faceVerifiedAt || !!r.overrideProcedure,
    faceCheckAvailable: !!f.method,
    faceCheckMethod: f.method,
    faceCheckProvider: (f as any).provider ?? null,
    /** When an enrolled face becomes usable for recovery (end of the cooling-off), if not yet. */
    livenessUsableFrom: f.livenessFrom ?? null,
    expiresAt: r.expiresAt,
  };
}

export function registerSecurityRoutes(app: Express, deps: SecurityRouteDeps): void {
  const { isAuthenticated, getUserId, requirePermission, isAdmin, limiter, auditLog } = deps;

  /**
   * GET /api/security/protection: what Settings → Security shows.
   *
   * Under duress this answers exactly as for an unrestricted account: nothing on the screen may
   * change. Only an explicit Emergency Lock, or a recovery support has opened, is shown.
   */
  app.get("/api/security/protection", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const u = rowsOf(await db.execute(sql`
        SELECT security_restriction, security_restricted_at, duress_pin_set_at,
               (duress_pin_hash IS NOT NULL) AS duress_set,
               (transfer_pin_hash IS NOT NULL AND forces_pin_reset = false) AS pin_ready
          FROM users WHERE id = ${userId}
      `))[0];
      if (!u) { res.status(404).json({ message: "Account not found" }); return; }
      const kind = parseRestriction(u.security_restriction);
      const locked = kind === "EMERGENCY_LOCK";
      const open = await openRequestFor(userId);
      const showRecovery = open && (locked || open.method === "SUPPORT_ASSISTED") ? open : null;
      const faceAvailable = showRecovery ? await faceCheckFor(userId) : false;
      res.json({
        duressPin: { set: !!u.duress_set, setAt: u.duress_pin_set_at ? new Date(u.duress_pin_set_at).toISOString() : null },
        transactionPinReady: !!u.pin_ready,
        emergencyLock: {
          active: locked,
          since: locked && u.security_restricted_at ? new Date(u.security_restricted_at).toISOString() : null,
          message: locked ? EMERGENCY_LOCK_MESSAGE : null,
        },
        recovery: customerView(showRecovery, faceAvailable),
      });
    } catch (e: any) { sendError(res, e, "Could not load your security settings."); }
  });

  /**
   * POST /api/security/duress-pin: set or change the duress PIN.
   * Proves the transaction PIN and the account password. Refused while restricted (security/gate.ts).
   */
  app.post("/api/security/duress-pin", isAuthenticated, limiter, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { pin, currentPin, password } = req.body ?? {};
      if (typeof pin !== "string" || !/^\d{4}$/.test(pin)) {
        res.status(400).json({ code: "INVALID_PIN", message: "Your duress PIN must be exactly 4 digits." });
        return;
      }
      if (typeof currentPin !== "string" || !/^\d{4}$/.test(currentPin)) {
        res.status(400).json({ code: "PIN_REQUIRED", message: "Enter your transaction PIN." });
        return;
      }
      if (typeof password !== "string" || !password) {
        res.status(400).json({ code: "PASSWORD_REQUIRED", message: "Enter your account password." });
        return;
      }
      const u = rowsOf(await db.execute(sql`
        SELECT password_hash, transfer_pin_hash, forces_pin_reset FROM users WHERE id = ${userId}
      `))[0];
      if (!u?.transfer_pin_hash || u.forces_pin_reset) {
        res.status(409).json({ code: "PIN_SETUP_REQUIRED", message: "Set your transaction PIN first." });
        return;
      }
      const check = await verifyTransferPin(userId, currentPin, pinContextOf(req, "duress-pin:set"));
      if (check.duress) { res.status(DURESS_COVER.status).json({ ...DURESS_COVER.body }); return; }
      if (check.locked) { res.status(403).json({ code: "ACCOUNT_LOCKED", message: "Too many incorrect PIN attempts. Try again later." }); return; }
      if (!check.valid) { res.status(401).json({ code: "WRONG_PIN", message: "Incorrect transaction PIN.", attemptsLeft: check.attemptsLeft }); return; }
      if (!u.password_hash || !(await bcrypt.compare(password, u.password_hash))) {
        res.status(401).json({ code: "WRONG_PASSWORD", message: "That password is not right." });
        return;
      }
      // Never the same as the transaction PIN, so the two can never be confused when typed.
      if (await bcrypt.compare(pin, u.transfer_pin_hash)) {
        res.status(400).json({ code: "PIN_NOT_ALLOWED", message: PIN_COLLISION_MESSAGE });
        return;
      }
      // Any 4 digits the customer chooses, as for the transaction PIN: no "weak pattern" refusal.
      const hash = await bcrypt.hash(pin, 12);
      await db.execute(sql`UPDATE users SET duress_pin_hash = ${hash}, duress_pin_set_at = now() WHERE id = ${userId}`);
      await recordIncidentEvent(db, {
        userId,
        event: "DURESS_PIN_SET",
        actor: { type: "CUSTOMER", id: userId },
        ip: getClientIp(req),
      });
      res.json({ success: true, duressPin: { set: true } });
    } catch (e: any) { sendError(res, e, "Could not save your duress PIN."); }
  });

  /** DELETE /api/security/duress-pin: remove it. Same proofs as setting it. */
  app.delete("/api/security/duress-pin", isAuthenticated, limiter, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const { currentPin, password } = req.body ?? {};
      if (typeof currentPin !== "string" || !/^\d{4}$/.test(currentPin) || typeof password !== "string" || !password) {
        res.status(400).json({ code: "PROOF_REQUIRED", message: "Enter your transaction PIN and account password." });
        return;
      }
      const u = rowsOf(await db.execute(sql`SELECT password_hash, email, phone, first_name FROM users WHERE id = ${userId}`))[0];
      const check = await verifyTransferPin(userId, currentPin, pinContextOf(req, "duress-pin:remove"));
      if (check.duress) { res.status(DURESS_COVER.status).json({ ...DURESS_COVER.body }); return; }
      if (check.locked) { res.status(403).json({ code: "ACCOUNT_LOCKED", message: "Too many incorrect PIN attempts. Try again later." }); return; }
      if (!check.valid) { res.status(401).json({ code: "WRONG_PIN", message: "Incorrect transaction PIN.", attemptsLeft: check.attemptsLeft }); return; }
      if (!u?.password_hash || !(await bcrypt.compare(password, u.password_hash))) {
        res.status(401).json({ code: "WRONG_PASSWORD", message: "That password is not right." });
        return;
      }
      // Third step: a one-time code to the email (or, where SMS can be delivered, the phone) on the account.
      const smsOk = !!u.phone && smsDeliverable();
      const via: "email" | "sms" = req.body?.via === "sms" && smsOk ? "sms" : "email";
      const channel = via === "sms" ? "DURESS_REMOVE_SMS" : "DURESS_REMOVE";
      const code = typeof req.body?.code === "string" ? req.body.code.trim() : "";
      if (!code) {
        if (via === "email" && !u.email) {
          res.status(409).json({ code: "NO_EMAIL", message: "Add an email address to your account first." });
          return;
        }
        const sent = await issueCode({ userId, channel, destination: String(via === "sms" ? u.phone : u.email), firstName: u.first_name });
        res.status(202).json({
          code: "CODE_SENT",
          via,
          masked: sent.masked,
          sent: sent.sent,
          channels: { email: !!u.email, sms: smsOk },
          message: via === "sms" ? `Enter the code we texted to ${sent.masked}.` : `Enter the code we emailed to ${sent.masked}.`,
        });
        return;
      }
      const checked = await verifyCode({ userId, channel, code });
      if (!checked.ok) {
        res.status(400).json({
          code: checked.code,
          message: checked.message,
          ...(checked.code === "INCORRECT" ? { attemptsLeft: checked.attemptsLeft } : {}),
        });
        return;
      }
      const ip = getClientIp(req);
      const actor = { type: "CUSTOMER" as const, id: userId };
      // Removing it also ends duress mode, if it is on: the real PIN and the password were just proven.
      const endedDuress = await db.transaction(async (tx: any) => {
        await tx.execute(sql`UPDATE users SET duress_pin_hash = NULL, duress_pin_set_at = NULL WHERE id = ${userId}`);
        await recordIncidentEvent(tx, { userId, event: "DURESS_PIN_REMOVED", actor, ip });
        if ((await readSecurityRestriction(tx, userId)) !== "DURESS") return false;
        await liftSecurityRestrictionTx(tx, { userId, actor, ip, ownerEndsDuress: true });
        return true;
      });
      const cards = endedDuress ? await unfreezeSecurityFrozenCards(userId).catch(() => ({ unfrozen: 0, failed: 0 })) : null;
      res.json({
        success: true,
        duressPin: { set: false },
        ...(endedDuress
          ? { duressEnded: true, cardsUnfrozen: cards?.unfrozen ?? 0, message: "Duress PIN removed. Your account is back to normal." }
          : {}),
      });
    } catch (e: any) { sendError(res, e, "Could not remove your duress PIN."); }
  });

  /**
   * POST /api/security/emergency-lock: the customer locks their own account.
   *
   * Only the signed-in session and an explicit confirmation: locking only ever protects the
   * customer, so it must be quick to reach in an emergency. Ends every session, this one included.
   */
  app.post("/api/security/emergency-lock", isAuthenticated, limiter, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      if (req.body?.confirm !== true) {
        res.status(400).json({ code: "CONFIRMATION_REQUIRED", message: "Confirm that you want to lock your account." });
        return;
      }
      const ctx = pinContextOf(req, "customer:emergency-lock");
      const result = await activateSecurityRestriction(userId, "EMERGENCY_LOCK", {
        via: "customer:emergency-lock",
        actor: { type: "CUSTOMER", id: userId },
        ip: ctx.ip,
        deviceId: ctx.deviceId,
        userAgent: ctx.userAgent,
      });
      /*
       * The activation destroyed every stored session, but express-session would write this
       * request's in-memory session back on response, so destroy it here too.
       */
      await new Promise<void>((resolve) => (req.session?.destroy ? req.session.destroy(() => resolve()) : resolve()));
      res.clearCookie(USER_SESSION_COOKIE);
      res.clearCookie(LEGACY_SESSION_COOKIE);
      res.json({
        locked: true,
        alreadyLocked: result.alreadyActive,
        signedOut: true,
        message:
          "Your account is locked. Money can still be paid in, but nothing can leave it. You have been signed out " +
          "everywhere. To unlock it, sign in with your password and take a quick live selfie.",
      });
    } catch (e: any) { sendError(res, e, "Could not lock your account. Please try again or contact support."); }
  });

  const requireOpenRequest = async (req: any, res: any): Promise<RecoveryRequest | null> => {
    const userId = getUserId(req);
    const id = String(req.body?.requestId ?? "");
    const r = id ? await getRequest(id) : null;
    if (!r || r.userId !== userId) {
      res.status(404).json({ code: "RECOVERY_NOT_FOUND", message: "Recovery request not found. Please start again." });
      return null;
    }
    if (r.status !== "OPEN" || new Date(r.expiresAt).getTime() <= Date.now()) {
      res.status(409).json({ code: "RECOVERY_NOT_OPEN", message: "This recovery has expired or finished. Please start again." });
      return null;
    }
    return r;
  };

  const sendRecoveryCode = async (userId: string) => {
    const u = rowsOf(await db.execute(sql`SELECT email, first_name FROM users WHERE id = ${userId}`))[0];
    if (!u?.email) throw new RecoveryError("NO_EMAIL", "There is no email address on this account. Contact support.", 409);
    const sent = await issueCode({ userId, channel: "SECURITY_RECOVERY", destination: String(u.email), firstName: u.first_name });
    return { emailMasked: maskEmail(String(u.email)), emailSent: sent.sent };
  };

  app.get("/api/security/recovery/status", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const kind = await readSecurityRestriction(db, userId);
      const open = await openRequestFor(userId);
      const visible = open && (kind === "EMERGENCY_LOCK" || open.method === "SUPPORT_ASSISTED") ? open : null;
      const face = visible ? await faceCheckFor(userId) : false;
      res.json({ locked: kind === "EMERGENCY_LOCK", recovery: customerView(visible, face) });
    } catch (e: any) { sendError(res, e, "Could not load your recovery."); }
  });

  /** Start (or resume) recovery, and email the first code. */
  app.post("/api/security/recovery/start", isAuthenticated, limiter, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const r = await startCustomerRecovery(userId, getClientIp(req));
      const face = await faceCheckFor(userId);
      const email = !r.emailVerifiedAt ? await sendRecoveryCode(userId) : null;
      res.json({ recovery: customerView(r, face), ...(email ?? {}) });
    } catch (e: any) { sendError(res, e, "Could not start recovery."); }
  });

  app.post("/api/security/recovery/resend-email", isAuthenticated, limiter, async (req: any, res) => {
    try {
      const r = await requireOpenRequest(req, res);
      if (!r) return;
      res.json(await sendRecoveryCode(r.userId));
    } catch (e: any) { sendError(res, e, "Could not send the code."); }
  });

  app.post("/api/security/recovery/verify-email", isAuthenticated, limiter, async (req: any, res) => {
    try {
      const r = await requireOpenRequest(req, res);
      if (!r) return;
      const code = String(req.body?.code ?? "").trim();
      const outcome = await verifyCode({ userId: r.userId, channel: "SECURITY_RECOVERY", code });
      if (!outcome.ok) {
        await recordProofFailure(r.userId, r.id, "EMAIL", { ip: getClientIp(req), detail: outcome.code });
        res.status(400).json({ code: outcome.code, message: outcome.message, ...(outcome.code === "INCORRECT" ? { attemptsLeft: outcome.attemptsLeft } : {}) });
        return;
      }
      const updated = await recordProof(r.userId, r.id, "EMAIL", { ip: getClientIp(req) });
      res.json({ recovery: customerView(updated, await faceCheckFor(r.userId)) });
    } catch (e: any) { sendError(res, e, "Could not check the code."); }
  });

  app.post("/api/security/recovery/verify-password", isAuthenticated, limiter, async (req: any, res) => {
    try {
      const r = await requireOpenRequest(req, res);
      if (!r) return;
      if (!r.emailVerifiedAt) { res.status(409).json({ code: "EMAIL_FIRST", message: "Enter the code we emailed you first." }); return; }
      const password = req.body?.password;
      const u = rowsOf(await db.execute(sql`SELECT password_hash FROM users WHERE id = ${r.userId}`))[0];
      if (typeof password !== "string" || !u?.password_hash || !(await bcrypt.compare(password, u.password_hash))) {
        const { closed } = await recordProofFailure(r.userId, r.id, "PASSWORD", { ip: getClientIp(req) });
        res.status(401).json({
          code: closed ? "RECOVERY_CLOSED" : "WRONG_PASSWORD",
          message: closed ? "Too many incorrect passwords. This recovery was closed. Start again later or contact support." : "That password is not right.",
        });
        return;
      }
      const updated = await recordProof(r.userId, r.id, "PASSWORD", { ip: getClientIp(req) });
      res.json({ recovery: customerView(updated, await faceCheckFor(r.userId)) });
    } catch (e: any) { sendError(res, e, "Could not check your password."); }
  });

  app.post("/api/security/recovery/verify-face", isAuthenticated, limiter, async (req: any, res) => {
    try {
      const r = await requireOpenRequest(req, res);
      if (!r) return;
      if (!r.emailVerifiedAt || !r.passwordVerifiedAt) {
        res.status(409).json({ code: "STEPS_OUT_OF_ORDER", message: "Verify your email and password first." });
        return;
      }
      const image = req.body?.image;
      if (typeof image !== "string" || !image) { res.status(400).json({ code: "IMAGE_REQUIRED", message: "Take a selfie to continue." }); return; }
      if (!(await FacialVerificationService.canVerify(r.userId).catch(() => false))) {
        res.status(409).json({
          code: "FACE_CHECK_UNAVAILABLE",
          message: "We can't check your face for this account right now. Contact support to finish recovery with an identity check.",
        });
        return;
      }
      const decision = await FacialVerificationService.verify({ userId: r.userId, liveImage: image, purpose: "SECURITY_RECOVERY", ip: getClientIp(req) ?? undefined });
      if (!decision.verified) {
        await recordProofFailure(r.userId, r.id, "FACE", { ip: getClientIp(req), detail: decision.reason });
        res.status(401).json({
          code: decision.blockedUntil ? "FACIAL_VERIFICATION_BLOCKED" : "FACIAL_VERIFICATION_FAILED",
          message: decision.reason ?? "We could not verify your face. Please try again.",
          ...(decision.attemptsLeft !== undefined ? { attemptsLeft: decision.attemptsLeft } : {}),
        });
        return;
      }
      const updated = await recordProof(r.userId, r.id, "FACE", { ip: getClientIp(req), faceMethod: `${decision.provider}:${decision.method}` });
      res.json({ recovery: customerView(updated, { method: "IDENTITY_PHOTO" }) });
    } catch (e: any) { sendError(res, e, "Could not check your selfie."); }
  });

  /*
   * bytID result, read by the server from bytID. The session id is the one stored on the recovery
   * request when it was opened; anything the app sends is ignored. A passed liveness session is then
   * matched against the photo on the customer's own BVN/NIN record, once.
   */
  const confirmBytid = async (req: any, res: any, r: RecoveryRequest): Promise<void> => {
    const ip = getClientIp(req);
    const sessionId = r.livenessSessionId!;
    const fail = async (detail: string, status = 401, message = "We could not confirm it was you. Please try again, or contact support.") => {
      await setLivenessSession(r.userId, r.id, null, null);
      await recordProofFailure(r.userId, r.id, "FACE", { ip, detail });
      res.status(status).json({ code: "FACIAL_VERIFICATION_FAILED", message });
    };
    try {
      // The same provider step every identity check uses (identity/verification.ts).
      const out = await checkLivenessAndFace(r.userId, sessionId, `pprecfm_${sessionId}`);
      if (out.state === "PENDING") {
        res.status(202).json({ code: "FACE_CHECK_PENDING", message: "Still checking your selfie. Finish it in the browser, then try again.", status: "pending" });
        return;
      }
      await recordIncidentEvent(db, {
        userId: r.userId, recoveryRequestId: r.id, event: "LIVENESS_FACE_MATCH",
        actor: { type: "SYSTEM", id: "bytid" }, ip,
        details: { verificationId: out.verificationId ?? null, result: out.detail, score: out.score ?? null, registry: out.registry ?? null },
      });
      if (out.state !== "PASSED") {
        await fail(out.detail === "no_registry_id" ? "bytid:no_registry_id" : `bytid:${out.detail}`);
        return;
      }
      await setLivenessSession(r.userId, r.id, null, null);
      const updated = await recordProof(r.userId, r.id, "FACE", { ip, faceMethod: `bytid:LIVENESS+${out.registry!.toUpperCase()}_PHOTO` });
      res.json({ recovery: customerView(updated, { method: "LIVENESS" }) });
    } catch (e: any) {
      if (e instanceof BytidError) {
        if (e.code === "liveness_not_usable" || e.code === "duplicate_reference") { await fail(`bytid:${e.code}`, 409, "That selfie check can't be used again. Start a new one."); return; }
        console.error(`[SecurityRecovery] bytID confirm failed: ${e.code} ${e.message}`);
        res.status(503).json({ code: "LIVENESS_CHECK_UNAVAILABLE", message: "The selfie check is unavailable right now. Please try again shortly." });
        return;
      }
      sendError(res, e, "Could not check your selfie.");
    }
  };

  /*
   * ── Emergency Lock: the face check on the login screen (no session yet) ─────────────────────
   *
   * POST /api/auth/login answered 202 EMERGENCY_LOCK_FACE_REQUIRED after the right password and
   * stored `pendingLockedSignIn` in this session. These two routes read the customer ONLY from that
   * marker (never the body), so the face check cannot be started for someone else's account.
   * On a pass the lock is lifted and `lockUnlocked` lets the client's repeated sign-in through on
   * the same device. Each attempt and outcome goes on the incident trail.
   */
  const LOCKED_SIGN_IN_TTL_MS = 30 * 60 * 1000;
  const lockedSubject = async (req: any, res: any): Promise<{ userId: string; requestId: string; deviceId: string | null; r: RecoveryRequest } | null> => {
    const p = req.session?.pendingLockedSignIn;
    const ok = p && typeof p.userId === "string" && typeof p.requestId === "string" && typeof p.startedAt === "number"
      && Date.now() - p.startedAt < LOCKED_SIGN_IN_TTL_MS && p.startedAt <= Date.now();
    const r = ok ? await getRequest(p.requestId) : null;
    if (!ok || !r || r.userId !== p.userId) {
      res.status(401).json({ code: "SIGN_IN_AGAIN", message: "Please sign in again to continue." });
      return null;
    }
    if (r.status !== "OPEN" || new Date(r.expiresAt).getTime() <= Date.now()) {
      res.status(409).json({ code: "SIGN_IN_AGAIN", message: "This check has finished. Sign in again to start a new one." });
      return null;
    }
    return { userId: p.userId, requestId: p.requestId, deviceId: p.deviceId ?? null, r };
  };

  app.post("/api/auth/locked/face/start", lockedSignInLimiter, async (req: any, res) => {
    try {
      const s = await lockedSubject(req, res);
      if (!s) return;
      if (!s.r.passwordVerifiedAt) { res.status(401).json({ code: "SIGN_IN_AGAIN", message: "Please sign in again to continue." }); return; }
      if (!(await livenessAvailable(s.userId))) {
        res.status(409).json({ code: "EMERGENCY_LOCK_SUPPORT_REQUIRED", message: "The live selfie check isn't available for this account. PulsePay support will confirm it's you." });
        return;
      }
      const origin = deps.publicOrigin ? deps.publicOrigin() : (process.env.APP_URL || "https://pulsepay.com.ng").trim();
      const session = await openLivenessSession(`pplock_${s.requestId.replace(/-/g, "").slice(0, 12)}_${Date.now()}`, origin);
      if (!(await setLivenessSession(s.userId, s.requestId, "bytid", session.sessionId))) {
        res.status(409).json({ code: "SIGN_IN_AGAIN", message: "This check has finished. Sign in again to start a new one." });
        return;
      }
      await recordIncidentEvent(db, {
        userId: s.userId, recoveryRequestId: s.requestId, event: "LIVENESS_CHECK_STARTED",
        actor: { type: "CUSTOMER", id: s.userId }, ip: getClientIp(req), details: { provider: "bytid", via: "login" },
      });
      res.status(201).json({ captureUrl: session.url, expiresAt: session.expiresAt });
    } catch (e: any) {
      if (e instanceof BytidError) {
        console.error(`[LockedSignIn] bytID start failed: ${e.code} ${e.message}`);
        res.status(503).json({ code: "LIVENESS_CHECK_UNAVAILABLE", message: "The selfie check is unavailable right now. Please try again shortly." });
        return;
      }
      sendError(res, e, "Could not start the face check.");
    }
  });

  /** Support-assisted unlock: the customer proves their email at sign-in (see the login route). */
  app.post("/api/auth/locked/email/verify", lockedSignInLimiter, async (req: any, res) => {
    try {
      const s = await lockedSubject(req, res);
      if (!s) return;
      if (s.r.method !== "SUPPORT_ASSISTED") { res.status(409).json({ code: "SIGN_IN_AGAIN", message: "Please sign in again to continue." }); return; }
      const code = String(req.body?.code ?? "").trim();
      const outcome = await verifyCode({ userId: s.userId, channel: "SECURITY_RECOVERY", code });
      if (!outcome.ok) {
        await recordProofFailure(s.userId, s.requestId, "EMAIL", { ip: getClientIp(req), detail: outcome.code });
        res.status(400).json({ code: outcome.code, message: outcome.message });
        return;
      }
      await recordProof(s.userId, s.requestId, "EMAIL", { ip: getClientIp(req) });
      delete req.session.pendingLockedSignIn;
      res.json({ verified: true, message: "Thank you. PulsePay support will finish confirming it's you and unlock your account." });
    } catch (e: any) { sendError(res, e, "Could not check that code."); }
  });

  app.post("/api/auth/locked/face/confirm", lockedSignInLimiter, async (req: any, res) => {
    const s = await lockedSubject(req, res);
    if (!s) return;
    const ip = getClientIp(req);
    const sessionId = s.r.livenessSessionId;
    if (s.r.livenessProvider !== "bytid" || !sessionId) {
      res.status(409).json({ code: "FACE_CHECK_NOT_STARTED", message: "Start the selfie check first." });
      return;
    }
    const fail = async (detail: string) => {
      await setLivenessSession(s.userId, s.requestId, null, null);
      await recordProofFailure(s.userId, s.requestId, "FACE", { ip, detail });
      const after = await closeAfterFaceFailures(s.userId, s.requestId, ip);
      res.status(401).json({
        code: after.closed ? "FACE_CHECK_FAILED_FINAL" : "FACE_CHECK_FAILED",
        attemptsLeft: after.attemptsLeft,
        message: after.closed
          ? "We couldn't confirm it was you, so your account stays locked. You can sign in again later to try once more."
          : `We couldn't confirm it was you, so your account stays locked. ${after.attemptsLeft} ${after.attemptsLeft === 1 ? "try" : "tries"} left. Use good light and face the camera.`,
      });
    };
    try {
      const out = await checkLivenessAndFace(s.userId, sessionId, `pplockfm_${sessionId}`);
      if (out.state === "PENDING") {
        res.status(202).json({ code: "FACE_CHECK_PENDING", message: "Still checking your selfie." });
        return;
      }
      await recordIncidentEvent(db, {
        userId: s.userId, recoveryRequestId: s.requestId, event: "LIVENESS_FACE_MATCH",
        actor: { type: "SYSTEM", id: "bytid" }, ip,
        details: { via: "login", verificationId: out.verificationId ?? null, result: out.detail, score: out.score ?? null, registry: out.registry ?? null },
      });
      if (out.state !== "PASSED") { await fail(`bytid:${out.detail}`); return; }
      await setLivenessSession(s.userId, s.requestId, null, null);
      await recordProof(s.userId, s.requestId, "FACE", { ip, faceMethod: `bytid:LIVENESS+${out.registry!.toUpperCase()}_PHOTO` });
      await completeLockedSignIn(s.userId, s.requestId, ip);
      delete req.session.pendingLockedSignIn;
      req.session.lockUnlocked = { userId: s.userId, deviceId: s.deviceId, at: Date.now() };
      await new Promise<void>((resolve) => (typeof req.session?.save === "function" ? req.session.save(() => resolve()) : resolve()));
      res.json({ unlocked: true, message: "It's you. Your account is unlocked; signing you in now." });
    } catch (e: any) {
      if (e instanceof BytidError) {
        if (e.code === "liveness_not_usable" || e.code === "duplicate_reference") { await fail(`bytid:${e.code}`); return; }
        console.error(`[LockedSignIn] bytID confirm failed: ${e.code} ${e.message}`);
        res.status(503).json({ code: "LIVENESS_CHECK_UNAVAILABLE", message: "The selfie check is unavailable right now. Please try again shortly." });
        return;
      }
      sendError(res, e, "Could not check your selfie.");
    }
  });

  /**
   * Liveness face check (Identity system). Opens an ACCOUNT_RECOVERY session bound to this recovery
   * request and returns the hosted capture link. Only after the email code and the password.
   */
  app.post("/api/security/recovery/face/start", isAuthenticated, limiter, async (req: any, res) => {
    try {
      const r = await requireOpenRequest(req, res);
      if (!r) return;
      if (!r.emailVerifiedAt || !r.passwordVerifiedAt) {
        res.status(409).json({ code: "STEPS_OUT_OF_ORDER", message: "Verify your email and password first." });
        return;
      }
      const origin = deps.publicOrigin ? deps.publicOrigin() : (process.env.APP_URL || "https://pulsepay.com.ng").trim();
      const face = await faceCheckFor(r.userId);
      if (face.provider === "bytid") {
        const session = await openLivenessSession(`pprec_${r.id.replace(/-/g, "").slice(0, 12)}_${Date.now()}`, origin);
        if (!(await setLivenessSession(r.userId, r.id, "bytid", session.sessionId))) {
          res.status(409).json({ code: "RECOVERY_NOT_OPEN", message: "This recovery has expired or finished. Please start again." });
          return;
        }
        await recordIncidentEvent(db, {
          userId: r.userId, recoveryRequestId: r.id, event: "LIVENESS_CHECK_STARTED",
          actor: { type: "CUSTOMER", id: r.userId }, ip: getClientIp(req),
          details: { provider: "bytid", sessionId: session.sessionId },
        });
        res.status(201).json({ provider: "bytid", sessionId: session.sessionId, expiresAt: session.expiresAt, captureUrl: session.url });
        return;
      }
      const readiness = await getRecoveryReadiness(r.userId);
      if (!readiness.faceRecoveryAvailable) {
        const cooling = !!readiness.usableForRecoveryFrom && readiness.usableForRecoveryFrom > new Date();
        res.status(409).json({
          code: cooling ? "FACE_ENROLLMENT_TOO_RECENT" : "LIVENESS_CHECK_UNAVAILABLE",
          message: cooling
            ? `Your face was enrolled too recently to be used for recovery. You can use it from ${readiness.usableForRecoveryFrom!.toISOString()}, or contact support.`
            : "The live selfie check is not available for this account. Contact support to finish recovery with an identity check.",
          usableFrom: readiness.usableForRecoveryFrom?.toISOString() ?? null,
        });
        return;
      }
      const opened = await startRecoveryFaceCheck(r.userId, r.id);
      await recordIncidentEvent(db, {
        userId: r.userId, recoveryRequestId: r.id, event: "LIVENESS_CHECK_STARTED",
        actor: { type: "CUSTOMER", id: r.userId }, ip: getClientIp(req), details: { provider: "identity", sessionId: opened.sessionId },
      });
      res.status(201).json({
        provider: "identity",
        sessionId: opened.sessionId,
        expiresAt: opened.expiresAt,
        environment: opened.environment,
        captureUrl: captureUrl(origin, opened.sessionId, opened.captureToken),
      });
    } catch (e: any) {
      if (e instanceof RecoveryNotAvailableError) {
        res.status(409).json({ code: e.code, message: e.message, usableFrom: e.usableFrom?.toISOString() ?? null });
        return;
      }
      if (e instanceof FacialFlowError) {
        res.status(e.httpStatus).json({ code: e.code, message: e.message });
        return;
      }
      if (e instanceof BytidError) {
        console.error(`[SecurityRecovery] bytID liveness start failed: ${e.code} ${e.message}`);
        res.status(503).json({ code: "LIVENESS_CHECK_UNAVAILABLE", message: "The selfie check is unavailable right now. Please try again shortly, or contact support." });
        return;
      }
      sendError(res, e, "Could not start the selfie check.");
    }
  });

  /**
   * After capture: the server settles the session with the provider itself (a client verdict is
   * ignored), then spends the single-use proof for this request and records the FACE step.
   */
  app.post("/api/security/recovery/face/confirm", isAuthenticated, limiter, async (req: any, res) => {
    try {
      const r = await requireOpenRequest(req, res);
      if (!r) return;
      if (r.livenessProvider === "bytid" && r.livenessSessionId) {
        await confirmBytid(req, res, r);
        return;
      }
      const sessionId = String(req.body?.sessionId ?? "");
      if (!/^[0-9a-f-]{36}$/i.test(sessionId)) { res.status(400).json({ code: "SESSION_REQUIRED", message: "Take the selfie first." }); return; }
      const jobRef = typeof req.body?.jobId === "string" ? req.body.jobId.trim() : null;
      const view: any = await completeSession(r.userId, sessionId, { jobRef }).catch((err: any) => {
        if (err instanceof FacialFlowError) return { status: "ERROR", code: err.code };
        throw err;
      });
      if (view?.status && !["PASSED", "FAILED", "REVIEW", "EXPIRED", "ERROR"].includes(String(view.status))) {
        res.status(202).json({ code: "FACE_CHECK_PENDING", message: "Still checking your selfie. Try again in a moment.", status: view.status });
        return;
      }
      const ok = await consumeRecoveryProof(r.userId, sessionId, r.id, { actorId: "security-recovery", ip: getClientIp(req) });
      if (!ok) {
        await recordProofFailure(r.userId, r.id, "FACE", { ip: getClientIp(req), detail: `liveness:${view?.status ?? "unknown"}` });
        res.status(401).json({ code: "FACIAL_VERIFICATION_FAILED", message: "We could not confirm it was you. Please try again, or contact support." });
        return;
      }
      const updated = await recordProof(r.userId, r.id, "FACE", { ip: getClientIp(req), faceMethod: "identity:LIVENESS" });
      res.json({ recovery: customerView(updated, { method: "LIVENESS" }) });
    } catch (e: any) { sendError(res, e, "Could not check your selfie."); }
  });

  app.post("/api/security/recovery/complete", isAuthenticated, limiter, async (req: any, res) => {
    try {
      const r = await requireOpenRequest(req, res);
      if (!r) return;
      if (r.method !== "SELF_SERVICE") {
        res.status(409).json(
          proofsComplete(r)
            ? { code: "AWAITING_SUPPORT", message: "Your identity checks are done. PulsePay support will finish unlocking your account." }
            : { code: "RECOVERY_INCOMPLETE", message: "Finish every verification step first. If the selfie check is not available, PulsePay support will confirm your identity with you." },
        );
        return;
      }
      const out = await completeSelfService(r.userId, r.id, getClientIp(req));
      res.json({
        recovered: true,
        cardsUnfrozen: out.cardsUnfrozen,
        message:
          "Your account is unlocked. Set a new transaction PIN before you send money; transfers stay paused for 12 hours after you set it.",
      });
    } catch (e: any) { sendError(res, e, "Could not finish recovery."); }
  });

  app.post("/api/security/recovery/cancel", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      await cancelCustomerRecovery(userId, String(req.body?.requestId ?? ""), getClientIp(req));
      res.json({ success: true });
    } catch (e: any) { sendError(res, e, "Could not cancel recovery."); }
  });

  const userSummary = async (userId: string) => {
    const u = rowsOf(await db.execute(sql`
      SELECT id, first_name, last_name, email, security_restriction, security_restricted_at,
             (duress_pin_hash IS NOT NULL) AS duress_set, account_state
        FROM users WHERE id = ${userId}
    `))[0];
    if (!u) return null;
    return {
      id: String(u.id),
      name: [u.first_name, u.last_name].filter(Boolean).join(" ") || null,
      email: u.email ?? null,
      restriction: parseRestriction(u.security_restriction),
      restrictedAt: u.security_restricted_at ? new Date(u.security_restricted_at).toISOString() : null,
      duressPinSet: !!u.duress_set,
      accountState: u.account_state ?? null,
    };
  };

  /** GET /api/admin/security/incidents: the security review queue. */
  app.get("/api/admin/security/incidents", isAdmin, requirePermission("fraud.review"), async (req: any, res) => {
    try {
      const status = String(req.query.status ?? "ACTIVE").toUpperCase();
      const filter = status === "ALL" ? sql`` : sql`WHERE i.status = ${status === "RECOVERED" ? "RECOVERED" : "ACTIVE"}`;
      const rows = rowsOf(await db.execute(sql`
        SELECT i.*, u.first_name, u.last_name, u.email, u.security_restriction,
               (SELECT r.id FROM security_recovery_requests r
                 WHERE r.user_id = i.user_id AND r.status IN ('OPEN','AWAITING_SECOND_APPROVAL') LIMIT 1) AS open_recovery_id,
               (SELECT r.status FROM security_recovery_requests r
                 WHERE r.user_id = i.user_id AND r.status IN ('OPEN','AWAITING_SECOND_APPROVAL') LIMIT 1) AS open_recovery_status
          FROM security_incidents i JOIN users u ON u.id = i.user_id
          ${filter}
         ORDER BY i.activated_at DESC LIMIT 200
      `));
      await auditLog(req, "security_incidents_viewed", "security", undefined, { status });
      res.json(rows.map((r) => ({
        id: Number(r.id),
        userId: String(r.user_id),
        customerName: [r.first_name, r.last_name].filter(Boolean).join(" ") || null,
        customerEmail: r.email ?? null,
        kind: r.kind,
        status: r.status,
        activatedVia: r.activated_via,
        activatedIp: r.activated_ip,
        activatedDeviceId: r.activated_device_id,
        cardsFrozen: Number(r.cards_frozen ?? 0),
        cardsFreezeUnconfirmed: Number(r.cards_freeze_unconfirmed ?? 0),
        sessionsRevoked: !!r.sessions_revoked,
        activatedAt: r.activated_at ? new Date(r.activated_at).toISOString() : null,
        recoveredAt: r.recovered_at ? new Date(r.recovered_at).toISOString() : null,
        currentRestriction: parseRestriction(r.security_restriction),
        openRecoveryId: r.open_recovery_id ? String(r.open_recovery_id) : null,
        openRecoveryStatus: r.open_recovery_status ?? null,
      })));
    } catch (e: any) { sendError(res, e, "Could not load security incidents."); }
  });

  /** GET /api/admin/security/users/:userId: restriction, incidents, recoveries, full trail. */
  app.get("/api/admin/security/users/:userId", isAdmin, requirePermission("fraud.review"), async (req: any, res) => {
    try {
      const userId = String(req.params.userId);
      const user = await userSummary(userId);
      if (!user) { res.status(404).json({ message: "Customer not found" }); return; }
      const [incidents, recoveries, events] = await Promise.all([
        db.execute(sql`SELECT * FROM security_incidents WHERE user_id = ${userId} ORDER BY activated_at DESC LIMIT 50`),
        db.execute(sql`SELECT * FROM security_recovery_requests WHERE user_id = ${userId} ORDER BY created_at DESC LIMIT 50`),
        db.execute(sql`SELECT * FROM security_incident_events WHERE user_id = ${userId} ORDER BY created_at DESC, id DESC LIMIT 300`),
      ]);
      const activeDuress = await hasActiveDuressIncident(db, userId);
      await auditLog(req, "security_user_viewed", "user", userId, {});
      res.json({
        user,
        activeDuressIncident: activeDuress,
        faceCheckAvailable: await FacialVerificationService.canVerify(userId).catch(() => false),
        incidents: rowsOf(incidents),
        recoveries: rowsOf(recoveries).map((r) => ({ ...r, override_evidence: r.override_evidence ?? null })),
        events: rowsOf(events),
        overrideProcedures: OVERRIDE_PROCEDURES,
      });
    } catch (e: any) { sendError(res, e, "Could not load this customer's security record."); }
  });

  /** Staff lock an account for a customer who calls in (lost phone, coercion). */
  app.post("/api/admin/security/users/:userId/emergency-lock", isAdmin, requirePermission("accounts.restrict"), async (req: any, res) => {
    try {
      const staff = staffOf(req);
      if (!staff) { res.status(403).json({ code: "STAFF_REQUIRED", message: "Staff sign-in required." }); return; }
      const userId = String(req.params.userId);
      const reason = String(req.body?.reason ?? "").trim();
      if (reason.length < 10) { res.status(400).json({ code: "REASON_REQUIRED", message: "Give a reason (at least 10 characters)." }); return; }
      if (!(await userSummary(userId))) { res.status(404).json({ message: "Customer not found" }); return; }
      const result = await activateSecurityRestriction(userId, "EMERGENCY_LOCK", {
        via: "staff:emergency-lock",
        actor: { type: "STAFF", id: staff.id, name: [staff.name, staff.staffId].filter(Boolean).join(" · ") || null },
        ip: getClientIp(req),
      });
      await recordIncidentEvent(db, {
        userId, incidentId: result.incidentId, event: "STAFF_LOCK_REASON",
        actor: { type: "STAFF", id: staff.id, name: staff.name }, ip: getClientIp(req), details: { reason },
      });
      await auditLog(req, "security_emergency_lock", "user", userId, { reason, incidentId: result.incidentId });
      res.json({ success: true, incidentId: result.incidentId, alreadyActive: result.alreadyActive });
    } catch (e: any) { sendError(res, e, "Could not lock this account."); }
  });

  /** Open a support-assisted recovery. */
  app.post("/api/admin/security/users/:userId/recovery", isAdmin, requirePermission("accounts.unrestrict"), async (req: any, res) => {
    try {
      const staff = staffOf(req);
      if (!staff) { res.status(403).json({ code: "STAFF_REQUIRED", message: "Staff sign-in required." }); return; }
      const userId = String(req.params.userId);
      const reason = String(req.body?.reason ?? "").trim();
      if (reason.length < 10) { res.status(400).json({ code: "REASON_REQUIRED", message: "Describe how the customer contacted you (at least 10 characters)." }); return; }
      const r = await openAssistedRecovery(userId, staff, reason.slice(0, 1000), getClientIp(req));
      await auditLog(req, "security_recovery_opened", "user", userId, { recoveryId: r.id, reason });
      res.json({ recovery: r });
    } catch (e: any) { sendError(res, e, "Could not open recovery."); }
  });

  /** First review: approve (identity proven) or reject. */
  app.post("/api/admin/security/recovery/:id/review", isAdmin, requirePermission("accounts.unrestrict"), async (req: any, res) => {
    try {
      const staff = staffOf(req);
      if (!staff) { res.status(403).json({ code: "STAFF_REQUIRED", message: "Staff sign-in required." }); return; }
      const decision = req.body?.decision === "reject" ? "reject" : req.body?.decision === "approve" ? "approve" : null;
      const note = String(req.body?.note ?? "").trim();
      if (!decision) { res.status(400).json({ code: "DECISION_REQUIRED", message: "Choose approve or reject." }); return; }
      if (note.length < 10) { res.status(400).json({ code: "NOTE_REQUIRED", message: "Add a note (at least 10 characters)." }); return; }
      const r = await reviewAssistedRecovery(String(req.params.id), staff, decision, note.slice(0, 1000), getClientIp(req));
      await auditLog(req, `security_recovery_${decision === "approve" ? "first_approval" : "rejected"}`, "user", r.userId, { recoveryId: r.id, note });
      res.json({ recovery: r });
    } catch (e: any) { sendError(res, e, "Could not record the review."); }
  });

  /** Second approval by a different staff member: lifts the restriction. */
  app.post("/api/admin/security/recovery/:id/approve-second", isAdmin, requirePermission("accounts.unrestrict"), async (req: any, res) => {
    try {
      const staff = staffOf(req);
      if (!staff) { res.status(403).json({ code: "STAFF_REQUIRED", message: "Staff sign-in required." }); return; }
      const before = await getRequest(String(req.params.id));
      if (!before) { res.status(404).json({ code: "RECOVERY_NOT_FOUND", message: "Recovery request not found." }); return; }
      const out = await secondApproveAssistedRecovery(before.id, staff, getClientIp(req));
      await auditLog(req, "security_recovery_completed", "user", before.userId, { recoveryId: before.id, ...out });
      res.json({ recovered: true, ...out });
    } catch (e: any) { sendError(res, e, "Could not complete recovery."); }
  });

  /** Super admin: record an audited identity procedure in place of the face check. */
  app.post("/api/admin/security/recovery/:id/override", isAdmin, requirePermission("security.manage"), async (req: any, res) => {
    try {
      const staff = staffOf(req);
      if (!staff) { res.status(403).json({ code: "STAFF_REQUIRED", message: "Staff sign-in required." }); return; }
      const r = await overrideFaceCheck(String(req.params.id), staff, String(req.body?.procedure ?? ""), String(req.body?.evidence ?? ""), getClientIp(req));
      await auditLog(req, "security_recovery_face_override", "user", r.userId, { recoveryId: r.id, procedure: r.overrideProcedure, evidence: req.body?.evidence });
      res.json({ recovery: r });
    } catch (e: any) { sendError(res, e, "Could not record the override."); }
  });
}

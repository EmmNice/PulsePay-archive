import type { Express } from "express";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import {
  cancelDeletion,
  cancellationWindowDays,
  deletionBlockers,
  deletionStatus,
  requestDeletion,
} from "./accountLifecycle";
import { db } from "./db";
import { users } from "@workspace/db";
import { passwordResetTokens, activeSessions, contactVerifications } from "@workspace/db";
import { eq, and, gt, lt, sql } from "drizzle-orm";
import { storage } from "./storage";
import { emailConfig } from "./email/config.js";
import { sendEmail, emailDeliverable, otpEmailHtml, passwordResetEmailHtml, loginAlertEmailHtml, passwordChangedEmailHtml, accountClosureRequestedEmailHtml } from "./email";
import { sendSms, smsOtp, smsLoginAlert, smsPasswordChanged, smsAccountLocked } from "./sms";
import { authLimiter, registrationLimiter, otpLimiter, requireRecentActivity, describeSessionDevice } from "./security";
import { foreignBearerFamily, respondUnauthorized } from "./bearerSession";
import { revokeFamiliesForSession, revokeFamily } from "./refreshTokenStore";
import { deviceModelFromHeaders } from "./deviceModel";
import { describeSignInDevice } from "./signInDevice";
import {
  biometricEnrolmentStatus,
  issueBiometricToken,
  redeemBiometricToken,
  revokeBiometricToken,
} from "./biometricAuth";
import {
  issueTxnBiometricToken,
  redeemTxnBiometricToken,
  revokeTxnBiometricToken,
  txnBiometricEnrolmentStatus,
  issueTxnBiometricGrant,
  isTxnBiometricScope,
  TXN_BIOMETRIC_GRANT_TTL_MS,
} from "./biometricPin";
import { checkPinForDebit, pinContextOf } from "./pinGate";
import { recognitionDeviceId } from "./deviceCookie";
import { flagSessionForVerification } from "./identity/verificationRoutes";
import { livenessAvailable } from "./identity/verification";
import { beginLockedSignIn } from "./security/recovery";
import {
  beginRegistration,
  completeRegistration,
  beginAuthorization,
  completeAuthorization,
  revokeWebauthnCredential,
  webauthnEnrolmentStatus,
  issueWebauthnGrant,
  isWebauthnScope,
  WEBAUTHN_GRANT_TTL_MS,
} from "./webauthn";
import { issueAdminChallengeToken } from "./admin-token";
import { logSecurityEvent, getClientIp } from "./securityTelemetry";
import { LEGACY_SESSION_COOKIE, USER_SESSION_COOKIE } from "./integrations/auth/oidcAuth";
import { clearAdminSessionCookie } from "./admin-session";
import { toSafeUser } from "./safeUser";
// `safeUser.ts` cannot import `./db`, so the grant-aware limits block comes from `limits.ts`.
import { effectiveLimitsPayload } from "./limits";
import { testModeAllowed, isProduction } from "./env";
import {
  initiateReactivation,
  completeReactivation,
  bindDeviceAndKillOtherSessions,
  maskEmail,
} from "./device-auth";
import {
  LOGIN_ATTEMPT_LIMIT,
  LOGIN_BLOCK_DURATION_MS,
  clearLoginAttempts,
  attemptStateFromAccountCount,
  failedPasswordMessage,
  recordFailedLogin,
} from "./loginAttempts";
import { FacialVerificationService } from "./biometrics";
import { applyTransferHold, TRANSFER_HOLD_REASON } from "./transferHold";
import {
  assessRecognition,
  computeDeviceHash,
  ipPrefix,
  legacyDeviceHashes,
  rememberDevice,
} from "./deviceFingerprint";
import { ensureReferralCode, registerReferral } from "./referral";
import {
  issueCode,
  verifyCode,
  hasLiveCode,
  maskPhone,
  advanceIfContactsVerified,
  releaseSkippedPhoneStep,
  phoneVerificationEnforced,
  sandboxPhoneCode,
} from "./contactVerification";

/** A new user's primary key. These ids appear in URLs and ownership checks, so they come from a CSPRNG. */
function generateId() {
  return crypto.randomUUID();
}

/** The Terms version a signup is recorded against. Bump it when /terms or /privacy changes materially. */
export const CURRENT_TERMS_VERSION = "2026-08-15";

/**
 * Normalise a Nigerian mobile number to `0XXXXXXXXXX`, or null if implausible.
 * 9PSB needs one canonical number to open a wallet and match a BVN record.
 */
export function normalizeNgPhone(input: unknown): string | null {
  const digits = String(input ?? "").replace(/\D/g, "");
  if (/^0[789]\d{9}$/.test(digits)) return digits;                       // 08012345678
  if (/^2340[789]\d{9}$/.test(digits)) return digits.slice(3);           // +234 (0) 801…, trunk 0 kept
  if (/^234[789]\d{9}$/.test(digits)) return "0" + digits.slice(3);      // 2348012345678
  if (/^[789]\d{9}$/.test(digits)) return "0" + digits;                  // 8012345678
  return null;
}

/** A loose check. The verification email is the real proof. */
export function isPlausibleEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}

/**
 * Save the session with a hard 5-second timeout.
 * Returns "ok" | "error" | "timeout".
 *
 * req.session.save() never settles if the Postgres session store loses its connection. Callers must
 * treat anything other than "ok" as a failed login, or the client gets success followed by 401s.
 */
function saveSession(req: any): Promise<"ok" | "error" | "timeout"> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      console.error("[session] save timed out after 5 s — session not persisted");
      resolve("timeout");
    }, 5_000);
    req.session.save((err: any) => {
      clearTimeout(timer);
      if (err) {
        console.error("[session] save error:", err.message);
        resolve("error");
      } else {
        resolve("ok");
      }
    });
  });
}

/**
 * Count one failed password attempt against an account and return the new total.
 *
 * The increment runs in Postgres so concurrent wrong passwords cannot overwrite each other's count.
 * Returns the limit if the row vanished, so an unexpected result fails closed.
 */
async function countFailedPasswordAttempt(userId: string): Promise<number> {
  const [row] = await db
    .update(users)
    .set({ passwordAttempts: sql`${users.passwordAttempts} + 1` })
    .where(eq(users.id, userId))
    .returning({ passwordAttempts: users.passwordAttempts });
  return row?.passwordAttempts ?? LOGIN_ATTEMPT_LIMIT;
}

/**
 * Issue a fresh session id, with the same timeout semantics as saveSession().
 * Used whenever a session gains privilege, to prevent session fixation.
 */
function regenerateSession(req: any): Promise<"ok" | "error" | "timeout"> {
  if (req.__previousAuthSession === undefined) {
    req.__previousAuthSession = {
      sessionId: typeof req.session?.id === "string" ? req.session.id : null,
      userId: typeof req.session?.userId === "string" ? req.session.userId : null,
      pendingRetirementSessionId:
        typeof req.session?.pendingRetirementSessionId === "string"
          ? req.session.pendingRetirementSessionId
          : null,
    };
  }
  return new Promise((resolve) => {
    if (typeof req.session?.regenerate !== "function") {
      resolve("ok");
      return;
    }
    const timer = setTimeout(() => {
      console.error("[session] regenerate timed out after 5 s");
      resolve("timeout");
    }, 5_000);
    req.session.regenerate((err: any) => {
      clearTimeout(timer);
      if (err) {
        console.error("[session] regenerate error:", err.message);
        resolve("error");
      } else {
        resolve("ok");
      }
    });
  });
}

/**
 * Revoke another account's token family that this sign-in arrived carrying.
 *
 * Called on every sign-in path after the new session is saved, so a handset holding the previous
 * account's bearer pair stops authenticating as it (see `foreignBearerFamily` in bearerSession.ts).
 * Awaited so the old refresh token is dead before the response. Failures never fail the sign-in.
 */
async function retireForeignBearerFamily(req: any, userId: string, endpoint: string): Promise<void> {
  /*
   * Also disable the previous account's push registrations on this handset. Best-effort; see
   * storage.disablePushDevicesOfOtherUsers.
   */
  const deviceHeader = req.headers?.["x-device-id"];
  const deviceId = String((Array.isArray(deviceHeader) ? deviceHeader[0] : deviceHeader) ?? req.body?.deviceId ?? "").trim();
  if (deviceId && deviceId.length <= 128) {
    try {
      await storage.disablePushDevicesOfOtherUsers(deviceId, userId);
    } catch (err) {
      console.warn("[auth] could not retire other accounts' push registrations", err);
    }
  }

  const previous = req.__previousAuthSession as
    | { sessionId?: string | null; userId?: string | null; pendingRetirementSessionId?: string | null }
    | undefined;
  const retirementSessionId =
    previous?.pendingRetirementSessionId ??
    (previous?.userId && previous.userId !== userId ? previous.sessionId : null);
  if (retirementSessionId) {
    // Persist the old SID before its family is revoked. A retry after a transient
    // database failure will retry this exact cleanup instead of forgetting A.
    req.session.pendingRetirementSessionId = retirementSessionId;
    if ((await saveSession(req)) !== "ok") {
      await new Promise<void>((resolve) => req.session.destroy(() => resolve()));
      throw new Error("Could not persist account-switch retirement");
    }
    try {
      await revokeFamiliesForSession(retirementSessionId, "other_account_signed_in");
      await db
        .delete(activeSessions)
        .where(eq(activeSessions.sessionToken, retirementSessionId));
      delete req.session.pendingRetirementSessionId;
      if ((await saveSession(req)) !== "ok") {
        throw new Error("Could not complete account switch securely");
      }
    } catch (err) {
      // The pending marker stays on B's session and isAuthenticated blocks use
      // until a retried sign-in completes the old-family retirement.
      throw new Error("Could not complete account switch securely");
    }
  }

  const familyId = foreignBearerFamily(req.headers?.authorization, userId);
  if (!familyId) return;
  try {
    await revokeFamily(familyId, "other_account_signed_in");
    logSecurityEvent("bearer_family_retired_on_account_switch", {
      userId,
      ipAddress: getClientIp(req),
      endpoint,
      details: "Sign-in carried another account's token; that token family was revoked",
    }).catch(() => {});
  } catch (err) {
    console.warn("[auth] could not retire the previous account's token family", err);
  }
}

/**
 * How long a customer has to enter the emailed device-verification code after their password was
 * accepted. Longer than the code's own five-minute life, so they see "code expired" rather than a 401.
 */
export const REACTIVATION_CHALLENGE_TTL_MS = 15 * 60 * 1000;

/** What the session says about a device-verification attempt in progress. */
export type PendingReactivation = {
  userId: string;
  startedAt: number;
  /**
   * Whether completing this challenge carries the CBN 24-hour ₦20,000 ceiling. Set by the login
   * branch that issued the challenge, which can tell a device change from an unrecognised device.
   */
  cbnCeiling?: boolean;
};

/**
 * Which account, if any, the caller may reactivate.
 *
 * Only the /api/auth/login branch that has just accepted a password writes
 * `session.pendingReactivation`. A missing, malformed or expired marker is refused.
 */
export function resolveReactivationSubject(
  session: { pendingReactivation?: unknown } | undefined | null,
  now: number = Date.now(),
):
  | { userId: string; cbnCeiling: boolean }
  | { userId: null; reason: "absent" | "expired" } {
  const pending = (session as any)?.pendingReactivation as Partial<PendingReactivation> | undefined;
  const userId = typeof pending?.userId === "string" ? pending.userId.trim() : "";
  const startedAt = Number(pending?.startedAt);

  if (!userId || !Number.isFinite(startedAt) || startedAt <= 0) {
    return { userId: null, reason: "absent" };
  }
  // A marker dated in the future is a clock skew or a tampered store, not proof.
  if (startedAt > now || now - startedAt >= REACTIVATION_CHALLENGE_TTL_MS) {
    return { userId: null, reason: "expired" };
  }
  /*
   * A marker without `cbnCeiling` (written before the field existed) is read as `true`, so the CBN
   * ceiling is kept for challenges issued by the previous code. This lasts one challenge TTL.
   */
  return { userId, cbnCeiling: pending?.cbnCeiling !== false };
}

/** Six-digit OTP from a CSPRNG. `crypto.randomInt` is uniform and unpredictable, unlike Math.random. */
function generateOtp(): string {
  return String(crypto.randomInt(100000, 1000000));
}

/*
 * The attempt threshold and lock duration live in loginAttempts.ts, next to the per-email counter
 * that must agree with them.
 */

/** One message for every locked-out response. The `recovery` field says which path applies. */
const LOGIN_BLOCKED_MESSAGE =
  "Too many failed sign-in attempts. For your security, sign-in is locked for 24 hours.";

function retryAfterSecondsFrom(until: Date | null): number {
  if (!until) return Math.round(LOGIN_BLOCK_DURATION_MS / 1000);
  return Math.max(1, Math.ceil((until.getTime() - Date.now()) / 1000));
}

/**
 * A real bcrypt hash of a random value, used to equalise response time between "no such account"
 * and "wrong password". Generated at load so it is never a recognisable constant.
 */
const DUMMY_PASSWORD_HASH = bcrypt.hashSync(crypto.randomBytes(32).toString("hex"), 12);

export function registerLocalAuthRoutes(app: Express) {
  // Sign up step 1: create an unverified account and send OTPs.
  app.post("/api/auth/signup", authLimiter, registrationLimiter, async (req: any, res) => {
    try {
      const {
        email, password, firstName, lastName, middleName, phone,
        termsAccepted, termsVersion,
        referralCode: incomingReferralCode,
      } = req.body;
      const normalEmail = (email || "").toLowerCase().trim();
      const normalPhone = normalizeNgPhone(phone);

      if (!normalEmail || !password || !firstName || !lastName) {
        { res.status(400).json({ message: "Email, password, surname and first name are required" }); return; }
      }
      if (!isPlausibleEmail(normalEmail)) {
        { res.status(400).json({ code: "EMAIL_INVALID", message: "Enter a valid email address" }); return; }
      }
      // 9PSB needs a valid phone number to open a wallet, so it is required here.
      if (!normalPhone) {
        {
          res.status(400).json({
            code: "PHONE_INVALID",
            message: "Enter a valid Nigerian phone number, e.g. 0801 234 5678",
          });
          return;
        }
      }
      // Consent is enforced on the server, not only by the form checkbox.
      if (termsAccepted !== true) {
        {
          res.status(400).json({
            code: "TERMS_NOT_ACCEPTED",
            message: "You must accept the Terms of Service and Privacy Policy to create an account.",
          });
          return;
        }
      }

      // Password policy.
      if (password.length < 8) { res.status(400).json({ message: "Password must be at least 8 characters" }); return; }
      if (!/[a-zA-Z]/.test(password)) { res.status(400).json({ message: "Password must contain at least one letter" }); return; }
      if (!/[0-9]/.test(password)) { res.status(400).json({ message: "Password must contain at least one number" }); return; }

      // The admin email is pre-seeded and never allowed through signup.
      const ADMIN_EMAIL = (process.env.ADMIN_EMAIL ?? "").trim().toLowerCase();
      if (ADMIN_EMAIL && normalEmail === ADMIN_EMAIL) {
        { res.status(409).json({ message: "An account with this email already exists" }); return; }
      }

      const passwordHash = await bcrypt.hash(password, 12);
      const consent = {
        termsAcceptedAt: new Date(),
        termsVersion: String(termsVersion || CURRENT_TERMS_VERSION),
        termsAcceptedIp: getClientIp(req) ?? null,
      };

      const [existing] = await db.select().from(users).where(eq(users.email, normalEmail));
      let userId: string;
      let resumed = false;

      if (existing) {
        if (existing.isVerified) {
          { res.status(409).json({ message: "An account with this email already exists" }); return; }
        }
        /*
         * Resume the unverified registration rather than deleting it, keeping the same id and any
         * verified email, phone and details. Rows elsewhere may already reference this user id.
         */
        userId = existing.id;
        resumed = true;
        const phoneChanged = existing.phone !== normalPhone;
        await db.update(users).set({
          firstName: firstName.trim(),
          lastName: lastName.trim(),
          middleName: middleName?.trim() || null,
          phone: normalPhone,
          passwordHash,
          // A changed number has not been proven, so drop any prior proof.
          ...(phoneChanged ? { phoneVerified: false, phoneVerifiedAt: null } : {}),
          // Never move a resumed registration backwards past VERIFY.
          onboardingStep: existing.onboardingStep === "ACCOUNT" ? "VERIFY" : existing.onboardingStep,
          ...consent,
          updatedAt: new Date(),
        }).where(eq(users.id, userId));
      } else {
        userId = generateId();
        const referredBy = incomingReferralCode?.trim().toUpperCase() || null;
        await db.insert(users).values({
          id: userId,
          email: normalEmail,
          firstName: firstName.trim(),
          lastName: lastName.trim(),
          middleName: middleName?.trim() || null,
          phone: normalPhone,
          passwordHash,
          authProvider: "local",
          isVerified: false,
          onboardingStep: "VERIFY",
          referredBy,
          ...consent,
        });
        /*
         * Issued after the insert. `referral_code` has a unique index (migrate_referral_cash.ts), and
         * `ensureReferralCode` retries collisions and may return null, which the referral endpoint
         * heals on first read. A code clash must never fail the registration.
         */
        await ensureReferralCode(userId);
      }

      // Email and phone get different codes, so each channel is proven separately.
      /*
       * `sendEmail` never throws, so check the result. If the verification email did not send,
       * signup fails with 502. The user row is kept so a retry resumes it.
       */
      const emailIssue = await issueCode({ userId, channel: "EMAIL", destination: normalEmail, firstName });
      if (!emailIssue.sent) {
        res.status(502).json({
          code: "VERIFICATION_EMAIL_FAILED",
          message:
            "We could not send your verification email just now. Please try again in a moment — " +
            "your details have been saved.",
        });
        return;
      }
      // A failed SMS must not fail the signup. Email is the primary channel.
      const phoneIssue = await issueCode({ userId, channel: "PHONE", destination: normalPhone, firstName })
        .catch((e) => {
          console.error("[Signup] verification SMS failed:", e?.message);
          return null;
        });

      logSecurityEvent("signup_otp_sent", { userId, ipAddress: getClientIp(req), endpoint: "/api/auth/signup", details: resumed ? "Resumed pending registration; codes re-issued" : "Verification codes sent" });
      {
        res.status(201).json({
          pendingVerification: true,
          resumed,
          email: normalEmail,
          firstName: firstName.trim(),
          onboardingStep: "VERIFY",
          verification: {
            email: { masked: emailIssue.masked, sent: true },
            phone: {
              masked: maskPhone(normalPhone),
              // Never claim a message was sent when no provider is configured.
              sent: !!phoneIssue?.sent,
              required: phoneVerificationEnforced(),
              undeliverable: phoneIssue?.undeliverable ?? true,
              /*
               * The sandbox phone code is returned openly because it is not a secret: with no SMS
               * provider configured, testers need to know which code is accepted. Null once any
               * SMS provider is configured.
               */
              sandboxCode: phoneIssue?.sandboxCode ?? sandboxPhoneCode(),
            },
          },
        });
        return;
      }
    } catch (err: any) {
      console.error("Signup error:", err);
      res.status(500).json({ message: "Signup failed. Please try again." });
    }
  });

  // Sign up step 2: verify the email OTP and activate the account.
  app.post("/api/auth/verify-otp", authLimiter, async (req: any, res) => {
    try {
      const { email, code } = req.body;
      const normalEmail = (email || "").toLowerCase().trim();
      if (!normalEmail || !code) { res.status(400).json({ message: "Email and code are required" }); return; }

      const [pending] = await db.select().from(users).where(eq(users.email, normalEmail));
      if (!pending) { res.status(400).json({ message: "Account not found. Please sign up again." }); return; }
      if (pending.isVerified) {
        { res.status(400).json({ code: "ALREADY_VERIFIED", message: "This email is already verified. Please log in." }); return; }
      }

      const outcome = await verifyCode({ userId: pending.id, channel: "EMAIL", code });

      /*
       * Email codes are checked only against `contact_verifications`. The plaintext
       * `otp_verifications` table is no longer read or written (PIN reset uses the `PIN_RESET` channel).
       */
      if (!outcome.ok) {
        // Keep the `OTP_EXPIRED` code both clients branch on, and pass the attempts left.
        res.status(400).json({
          code: outcome.code === "EXPIRED" || outcome.code === "NO_CODE" ? "OTP_EXPIRED" : outcome.code,
          message: outcome.message,
          ...(outcome.code === "INCORRECT" ? { attemptsLeft: outcome.attemptsLeft } : {}),
        });
        return;
      }

      const [user] = await db.update(users)
        .set({ isVerified: true, emailVerifiedAt: new Date(), updatedAt: new Date() })
        .where(eq(users.email, normalEmail))
        .returning();
      if (!user) { res.status(400).json({ message: "Account not found. Please sign up again." }); return; }

      // Local ledger row, not the 9PSB account number. That needs KYC and is provisioned
      // later from the dashboard's Generate Account action.
      await storage.createWallet(user.id);

      if (user.referredBy) {
        registerReferral(user.id, user.referredBy).catch(() => {});
      }

      /*
       * The welcome email is not sent here because onboarding is not finished. It is sent from
       * `POST /api/onboarding/profile` when `onboardingStep` reaches COMPLETE (see onboarding.ts).
       */

      // New session id on authentication, to prevent session fixation.
      const regenerated = await regenerateSession(req);
      if (regenerated !== "ok") {
        { res.status(503).json({ message: "Verification service temporarily unavailable. Please try again in a moment." }); return; }
      }

      req.session.userId = user.id;
      req.session.authProvider = "local";
      // Persist the session before responding; see saveSession.
      const saved = await saveSession(req);
      if (saved !== "ok") {
        res.status(500).json({ message: "Session could not be persisted. Please try again." });
        return;
      }

      await retireForeignBearerFamily(req, user.id, "/api/auth/verify-otp");

      const nextStep = await advanceIfContactsVerified(user.id);

      logSecurityEvent("signup_verified", { userId: user.id, ipAddress: getClientIp(req), endpoint: "/api/auth/verify-otp", details: "Email verified" });
      const safeUser = toSafeUser(user as any);
      {
        res.status(200).json({
          ...safeUser,
          onboardingStep: nextStep,
          phoneVerificationRequired: phoneVerificationEnforced() && !user.phoneVerified,
        });
        return;
      }
    } catch (err: any) {
      console.error("verify-otp error:", err);
      res.status(500).json({ message: "Verification failed. Please try again." });
    }
  });

  /*
   * Test mode: auto-verify a pending user without OTP. Unauthenticated, so `testModeAllowed`
   * also requires a non-production environment and a flag copied into production does nothing.
   */
  app.post("/api/auth/test-verify", authLimiter, async (req: any, res) => {
    try {
      if (!testModeAllowed) {
        res.status(403).json({ message: "Test mode is not enabled." });
        return;
      }

      const { email } = req.body;
      const normalEmail = (email || "").toLowerCase().trim();
      if (!normalEmail) { res.status(400).json({ message: "Email is required" }); return; }

      const [user] = await db.select().from(users).where(eq(users.email, normalEmail));
      if (!user) { res.status(404).json({ message: "No account found for this email." }); return; }
      if (user.isVerified) { res.status(400).json({ message: "This account is already verified." }); return; }

      const [updatedUser] = await db.update(users)
        .set({ isVerified: true })
        .where(eq(users.email, normalEmail))
        .returning();
      if (!updatedUser) { res.status(500).json({ message: "Failed to verify account." }); return; }

      await storage.createWallet(updatedUser.id);

      // Clear any outstanding email code so test mode leaves the same state as a real verification.
      await db.delete(contactVerifications).where(
        and(
          eq(contactVerifications.userId, updatedUser.id),
          eq(contactVerifications.channel, "EMAIL"),
        ),
      );

      // New session id on authentication, to prevent session fixation.
      const regenerated = await regenerateSession(req);
      if (regenerated !== "ok") {
        { res.status(503).json({ message: "Verification service temporarily unavailable. Please try again in a moment." }); return; }
      }

      req.session.userId = updatedUser.id;
      req.session.authProvider = "local";

      const saveResult = await saveSession(req);
      if (saveResult !== "ok") {
        res.status(500).json({ message: "Session could not be persisted. Please try again." });
        return;
      }

      await retireForeignBearerFamily(req, updatedUser.id, "/api/auth/test-verify");

      logSecurityEvent("signup_verified", { userId: updatedUser.id, ipAddress: getClientIp(req), endpoint: "/api/auth/test-verify", details: "Test-mode auto-verify" });
      const safeUser = toSafeUser(updatedUser as any);
      res.status(200).json(safeUser);
    } catch (err: any) {
      console.error("test-verify error:", err);
      res.status(500).json({ message: "Test verification failed. Please try again." });
    }
  });

  // Sign up: resend OTP. otpLimiter (5 per 10 min per IP) sits on top of authLimiter so this
  // route cannot be used to flood the email and SMS providers.
  app.post("/api/auth/resend-otp", authLimiter, otpLimiter, async (req: any, res) => {
    try {
      const { email } = req.body;
      const normalEmail = (email || "").toLowerCase().trim();
      if (!normalEmail) { res.status(400).json({ message: "Email is required" }); return; }

      const [user] = await db.select().from(users).where(eq(users.email, normalEmail));
      if (!user) { res.status(404).json({ message: "No account found for this email." }); return; }

      // `channel` selects which code to resend. Defaults to email for clients that send only `{ email }`.
      const channel = String(req.body?.channel ?? "email").toUpperCase() === "PHONE" ? "PHONE" : "EMAIL";

      if (channel === "EMAIL" && user.isVerified) {
        { res.status(400).json({ message: "This account is already verified." }); return; }
      }
      if (channel === "PHONE" && user.phoneVerified) {
        { res.status(400).json({ message: "This phone number is already verified." }); return; }
      }
      if (channel === "PHONE" && !user.phone) {
        { res.status(400).json({ code: "PHONE_MISSING", message: "No phone number is on this account." }); return; }
      }

      const issued = await issueCode({
        userId: user.id,
        channel,
        destination: channel === "EMAIL" ? normalEmail : user.phone!,
        firstName: user.firstName,
      });

      {
        res.json({
          success: true,
          channel: channel.toLowerCase(),
          masked: issued.masked,
          // False when no SMS provider is configured, so the client does not claim a message was sent.
          sent: issued.sent,
          undeliverable: issued.undeliverable,
          // As at signup, expose the sandbox code when the phone code cannot be delivered.
          ...(channel === "PHONE" ? { sandboxCode: sandboxPhoneCode() } : {}),
        });
        return;
      }
    } catch (err: any) {
      console.error("resend-otp error:", err);
      res.status(500).json({ message: "Could not resend code. Please try again." });
    }
  });

  /**
   * POST /api/auth/verify-phone: prove possession of the phone number.
   *
   * Accepts an authenticated session or `{ email, code }`, because the phone may be verified
   * during signup before a session exists.
   */
  app.post("/api/auth/verify-phone", authLimiter, async (req: any, res) => {
    try {
      const { email, code } = req.body ?? {};
      if (!code) { res.status(400).json({ message: "Verification code is required" }); return; }

      const sessionUserId: string | undefined = req.session?.userId;
      const normalEmail = (email || "").toLowerCase().trim();
      const [user] = sessionUserId
        ? await db.select().from(users).where(eq(users.id, sessionUserId))
        : normalEmail
          ? await db.select().from(users).where(eq(users.email, normalEmail))
          : [undefined as any];

      // An unknown address gets the same reply as a wrong code, so this is not an account-existence oracle.
      if (!user) {
        res.status(400).json({ code: "INCORRECT", message: "That code is incorrect or has expired." });
        return;
      }
      if (user.phoneVerified) { res.json({ success: true, alreadyVerified: true, onboardingStep: user.onboardingStep }); return; }
      if (!user.phone) { res.status(400).json({ code: "PHONE_MISSING", message: "No phone number is on this account." }); return; }

      const outcome = await verifyCode({ userId: user.id, channel: "PHONE", code });
      if (!outcome.ok) {
        res.status(400).json({
          code: outcome.code,
          message: outcome.message,
          ...(outcome.code === "INCORRECT" ? { attemptsLeft: outcome.attemptsLeft } : {}),
        });
        return;
      }

      await db.update(users)
        .set({ phoneVerified: true, phoneVerifiedAt: new Date(), updatedAt: new Date() })
        .where(eq(users.id, user.id));

      const nextStep = await advanceIfContactsVerified(user.id);
      logSecurityEvent("phone_verified", { userId: user.id, ipAddress: getClientIp(req), endpoint: "/api/auth/verify-phone", details: "Phone number verified" });
      res.json({ success: true, onboardingStep: nextStep });
    } catch (err: any) {
      console.error("verify-phone error:", err);
      res.status(500).json({ message: "Verification failed. Please try again." });
    }
  });

  // Login. authLimiter allows 10 attempts per 15 minutes per IP.
  app.post("/api/auth/login", authLimiter, async (req: any, res) => {
    try {
      const { email, password } = req.body;
      if (!email || !password) {
        { res.status(400).json({ message: "Email and password are required" }); return; }
      }

      const normalisedEmail = email.toLowerCase().trim();
      let [user] = await db.select().from(users).where(eq(users.email, normalisedEmail));
      if (!user || !user.passwordHash) {
        // Spend the same bcrypt time as a real account so response time does not reveal existence.
        await bcrypt.compare(password, DUMMY_PASSWORD_HASH).catch(() => false);
        /*
         * Count the failure on the per-email counter, which exists with or without an account, so an
         * unknown address gets the same status, body, countdown and block as a known one.
         */
        const unknownState = await recordFailedLogin(normalisedEmail);
        if (unknownState.blocked) {
          res.status(403).json({
            code: "LOGIN_BLOCKED",
            message: LOGIN_BLOCKED_MESSAGE,
            retryAfterSeconds: retryAfterSecondsFrom(unknownState.blockedUntil),
            recovery: "password_reset",
          });
          return;
        }
        res.status(401).json({
          code: "INVALID_CREDENTIALS",
          message: failedPasswordMessage(unknownState),
          attemptsRemaining: unknownState.attemptsRemaining,
        });
        return;
      }

      /*
       * Administrators get no lockout exemption. An admin can still recover: the block lapses after
       * LOGIN_BLOCK_DURATION_MS (24h), a password reset clears it, and ADMIN_RESET_SECRET is break-glass.
       */

      /*
       * Brute-force protection for regular users. A timed block lapses on its own; a NULL
       * loginBlockedUntil on a blocked account was set by an administrator and needs an admin to lift.
       */
      /*
       * Whether a facial check is owed. Decided here, because the lapsed-lock branch below clears
       * the lock columns, but the 403 is only sent after a correct password, since it carries
       * `userId` and `maskedEmail`.
       */
      let facialOwed: null | "after_lockout" | "standing" = null;

      if (user.isLoginBlocked) {
        const until = user.loginBlockedUntil ? new Date(user.loginBlockedUntil) : null;
        if (until && until.getTime() <= Date.now()) {
          /*
           * The lock has lapsed, but if `requiresFacialVerification` is set a correct password alone
           * does not sign in; a facial check must pass. The flag is only set when the customer can
           * satisfy it (see the lock branch below).
           */
          await db
            .update(users)
            .set({ isLoginBlocked: false, passwordAttempts: 0, loginBlockedUntil: null })
            .where(eq(users.id, user.id));
          user = { ...user, isLoginBlocked: false, passwordAttempts: 0, loginBlockedUntil: null };

          // Recorded here, answered after the password check (see `facialOwed`).
          if (user.requiresFacialVerification) facialOwed = "after_lockout";
        } else if (until) {
          res.status(403).json({
            code: "LOGIN_BLOCKED",
            message: LOGIN_BLOCKED_MESSAGE,
            retryAfterSeconds: retryAfterSecondsFrom(until),
            recovery: "password_reset",
          });
          return;
        } else {
          res.status(403).json({
            code: "LOGIN_BLOCKED",
            message: "Your login has been blocked. Please contact support to restore access.",
            recovery: "support",
          });
          return;
        }
      }

      // A facial requirement outlives the lock, so a password reset does not bypass it.
      if (facialOwed === null && user.requiresFacialVerification && !user.isAdmin && !user.isSuperAdmin) {
        facialOwed = "standing";
      }

      const valid = user.passwordHash ? await bcrypt.compare(password, user.passwordHash) : false;
      if (!valid) {
        /*
         * Administrators are counted like everyone else and get the same response shape, so a
         * failed login does not reveal that an address belongs to an admin.
         */
        /*
         * `countFailedPasswordAttempt` is the account's own counter and decides whether this
         * account is blocked.
         */
        const newAttempts = await countFailedPasswordAttempt(user.id);
        /*
         * The per-email counter is still advanced because it rate-limits addresses with no account,
         * but the count shown comes from the account counter (see attemptStateFromAccountCount).
         */
        await recordFailedLogin(normalisedEmail);
        const state = attemptStateFromAccountCount(newAttempts, user.loginBlockedUntil ?? null);

        if (newAttempts >= LOGIN_ATTEMPT_LIMIT) {
          const blockedUntil = new Date(Date.now() + LOGIN_BLOCK_DURATION_MS);

          /*
           * Require a facial check after the lock only if this customer can pass one: the service is
           * available and the account has a baseline or a verified BVN/NIN. Otherwise keep the
           * ordinary 24-hour block with password-reset recovery.
           */
          const facialPossible = await FacialVerificationService.canVerify(user.id).catch(() => false);

          await db
            .update(users)
            .set({
              isLoginBlocked: true,
              passwordAttempts: 0,
              loginBlockedUntil: blockedUntil,
              ...(facialPossible ? { requiresFacialVerification: true } : {}),
            })
            .where(eq(users.id, user.id));

          logSecurityEvent("login_blocked", {
            userId: user.id,
            ipAddress: getClientIp(req),
            details:
              `Account blocked after ${newAttempts} failed attempts until ${blockedUntil.toISOString()}` +
              (facialPossible ? "; facial verification required to restore access" : "; facial verification unavailable for this account"),
            endpoint: "/api/auth/login",
          });

          /*
           * The same body the unknown-address branch sends at the same threshold, so the lock
           * response cannot tell a real account from a missing one. Any facial requirement is
           * disclosed only after a correct password (see `facialOwed` below).
           */
          res.status(403).json({
            code: "LOGIN_BLOCKED",
            message: LOGIN_BLOCKED_MESSAGE,
            retryAfterSeconds: Math.round(LOGIN_BLOCK_DURATION_MS / 1000),
            recovery: "password_reset",
          });
          return;
        }

        logSecurityEvent("failed_login", { userId: user.id, ipAddress: getClientIp(req), details: `Failed login attempt ${newAttempts}/${LOGIN_ATTEMPT_LIMIT}`, endpoint: "/api/auth/login" });
        // Safe to return the remaining count: the unknown-account branch returns the same body from the same counter.
        res.status(401).json({
          code: "INVALID_CREDENTIALS",
          message: failedPasswordMessage(state),
          attemptsRemaining: state.attemptsRemaining,
        });
        return;
      }

      // Success: reset both failed-attempt counters.
      if ((user.passwordAttempts ?? 0) > 0 || user.loginBlockedUntil) {
        await db.update(users).set({ passwordAttempts: 0, loginBlockedUntil: null }).where(eq(users.id, user.id));
      }
      await clearLoginAttempts(normalisedEmail);

      /*
       * Answer the facial requirement only now that the password is proven, because the response
       * carries `userId` and `maskedEmail`. A correct password still does not sign these customers in.
       */
      if (facialOwed) {
        logSecurityEvent("facial_verification_required", {
          userId: user.id,
          ipAddress: getClientIp(req),
          details:
            facialOwed === "after_lockout"
              ? "Lockout expired; facial verification required before password sign-in"
              : "Standing facial requirement; password alone is not sufficient",
          endpoint: "/api/auth/login",
        }).catch(() => {});
        res.status(403).json({
          code: "FACIAL_VERIFICATION_REQUIRED",
          message:
            facialOwed === "after_lockout"
              ? "Your 24-hour lock has ended. To protect your account, verify your face to sign in again."
              : "To protect your account, verify your face to sign in again.",
          userId: user.id,
          maskedEmail: maskEmail(user.email ?? ""),
          recovery: "facial_verification",
        });
        return;
      }

      // Unverified accounts cannot log in.
      if (!user.isVerified && !user.isAdmin && !user.isSuperAdmin) {
        logSecurityEvent("login_unverified", { userId: user.id, ipAddress: getClientIp(req), endpoint: "/api/auth/login", details: "Login attempt by unverified user" });
        { res.status(403).json({
          code: "EMAIL_NOT_VERIFIED",
          message: "Please verify your email address before logging in.",
          email: user.email,
        }); return; }
      }

      if (user.isSuspended) {
        { res.status(403).json({
          message: "Your account has been suspended. Please contact support.",
        }); return; }
      }

      /*
       * EMERGENCY LOCK. The right password is not enough: on this same screen, any device, the
       * customer passes a live face check against their verified BVN/NIN photo, and that lifts the
       * lock (security/routes.ts /api/auth/locked/face/*). Nothing else signs a locked account in,
       * and the lock never lifts by time. With no face to check against (or a duress incident),
       * PulsePay support verifies them instead. Every attempt is on the incident trail.
       */
      const lockUnlocked = (req.session as any)?.lockUnlocked as { userId?: string; deviceId?: string | null; at?: number } | undefined;
      // `justUnlocked`: the face check just lifted the lock on THIS device, which is stronger than the
      // email code, so the new-device step below is skipped and the device is bound with the CBN limit.
      const justUnlocked =
        !!lockUnlocked && lockUnlocked.userId === user.id && typeof lockUnlocked.at === "number" &&
        Date.now() - lockUnlocked.at < 10 * 60 * 1000 && (lockUnlocked.deviceId ?? null) === ((req.body.deviceId as string | undefined) || null);
      if ((user as any).securityRestriction === "EMERGENCY_LOCK") {
        const locked = await beginLockedSignIn(user.id, getClientIp(req), { faceAvailable: await livenessAvailable(user.id) });
        if (locked.kind === "SUPPORT" && locked.reason === "assisted_open" && locked.request && !locked.request.emailVerifiedAt) {
          // Support has opened a recovery: the customer proves their email here (password just proven),
          // then staff finish with their own identity check and two approvals.
          await issueCode({ userId: user.id, channel: "SECURITY_RECOVERY", destination: user.email!, firstName: user.firstName });
          req.session.pendingLockedSignIn = { userId: user.id, requestId: locked.request.id, deviceId: null, startedAt: Date.now() };
          if ((await saveSession(req)) !== "ok") {
            res.status(503).json({ message: "Verification service temporarily unavailable. Please try again in a moment." });
            return;
          }
          res.status(202).json({
            code: "EMERGENCY_LOCK_SUPPORT_VERIFY",
            maskedEmail: maskEmail(user.email!),
            message: "PulsePay support is helping you unlock your account. Enter the 6-digit code we just emailed you.",
          });
          return;
        }
        if (locked.kind === "SUPPORT") {
          res.status(403).json({
            code: "EMERGENCY_LOCK_SUPPORT_REQUIRED",
            message:
              locked.reason === "assisted_open"
                ? "Your account is locked. PulsePay support is already confirming your identity and will unlock it once that is done."
                : "Your account is locked. For your safety, PulsePay support needs to confirm it's you before it can be unlocked. " +
                  "Contact support@pulsepay.com.ng from the email on your account.",
          });
          return;
        }
        req.session.pendingLockedSignIn = {
          userId: user.id,
          requestId: locked.request.id,
          deviceId: (req.body.deviceId as string | undefined) || null,
          startedAt: Date.now(),
        };
        if ((await saveSession(req)) !== "ok") {
          res.status(503).json({ message: "Verification service temporarily unavailable. Please try again in a moment." });
          return;
        }
        res.status(202).json({
          code: "EMERGENCY_LOCK_FACE_REQUIRED",
          attemptsLeft: locked.attemptsLeft,
          message: "Your account is locked. Take a quick live selfie to confirm it's you, and we'll unlock it and sign you in.",
        });
        return;
      }

      // CBN one-account-one-device: a login from a new device, or an account in PENDING_REACTIVATION,
      // must verify by email code before the device is bound. On success the old device's session
      // is ended and the 24-hour ₦20,000 CBN limit applies.
      const deviceId = (req.body.deviceId as string | undefined) || null;
      const existingDevice = (user as any).boundDeviceId as string | null;
      const accountState = (user as any).accountState as string;
      const isNewDevice = !!(existingDevice && deviceId && existingDevice !== deviceId);

      /*
       * Device recognition, alongside the CBN binding. It uses a hash of the client id and headers
       * the client does not choose, so it catches a request with no bound device id that the
       * binding check would pass. Both feed the same OTP step-up.
       */
      // Browser sign-ins also carry the signed HttpOnly device cookie (deviceCookie.ts).
      const recognitionId = recognitionDeviceId(req, res, deviceId);
      const deviceHash = computeDeviceHash({
        deviceId: recognitionId,
        userAgent: req.headers["user-agent"] as string | undefined,
        acceptLanguage: req.headers["accept-language"] as string | undefined,
      });
      const currentIpPrefix = ipPrefix(getClientIp(req));
      const recognition = assessRecognition({
        deviceHash,
        // Accept hashes stored under the previous formula; the success path re-records the current
        // one, so accounts migrate themselves. See legacyDeviceHashes.
        legacyHashes: legacyDeviceHashes({
          deviceId: recognitionId,
          userAgent: req.headers["user-agent"] as string | undefined,
          acceptLanguage: req.headers["accept-language"] as string | undefined,
        }),
        ipPrefix: currentIpPrefix,
        knownDeviceHashes: (user as any).knownDeviceHashes ?? null,
        lastDeviceHash: (user as any).lastDeviceHash ?? null,
        lastLoginIpPrefix: (user as any).lastLoginIpPrefix ?? null,
        // No recorded hash is treated as the baseline, not a new device, so accounts that predate
        // recognition are not all asked for an OTP.
        firstLogin: !(user as any).lastDeviceHash,
      });

      // Admins are exempt from recognition step-up; admin sign-in has its own OTP second factor.
      const recognitionStepUp =
        recognition.stepUpRequired && !user.isAdmin && !user.isSuperAdmin;

      /*
       * `bound_device_id` holds one device, while `knownDeviceHashes` lists every verified device.
       * Step up only when the bound device differs and the device is also unrecognised, so a customer
       * using both app and browser is not re-verified and evicted on every switch. A genuinely unknown
       * device still verifies by email and gets the CBN 24-hour ₦20,000 limit.
       */
      const bindingStepUp = isNewDevice && recognition.newDevice;

      if (recognitionStepUp) {
        logSecurityEvent("device_step_up_required", {
          userId: user.id,
          ipAddress: getClientIp(req),
          details: `Sign-in from ${recognition.reason} — device ${deviceHash.slice(0, 12)}…, network ${currentIpPrefix ?? "unknown"}`,
          endpoint: "/api/auth/login",
        }).catch(() => {});
      }

      /*
       * The CBN ₦20,000 / 24-hour ceiling applies only when the permitted device changes: a binding
       * step-up, or PENDING_REACTIVATION (an admin cleared the binding, often for a lost handset).
       * A recognition-only step-up on the bound device verifies the customer without the ceiling.
       */
      const cbnCeilingApplies = accountState === "PENDING_REACTIVATION" || bindingStepUp;

      if (!justUnlocked && (accountState === "PENDING_REACTIVATION" || bindingStepUp || recognitionStepUp)) {
        await initiateReactivation(
          user.id,
          user.email!,
          user.firstName || "there",
          cbnCeilingApplies,
        );

        /*
         * Record in the session which account just passed the password check. /api/auth/reactivate
         * reads the subject only from here, never from the request body, so the email code cannot
         * be used without the password.
         */
        /*
         * `cbnCeiling` is decided here and carried in the session, because `bound_device_id` is
         * overwritten at /api/auth/reactivate and the client must not choose whether it is capped.
         */
        req.session.pendingReactivation = {
          userId: user.id,
          startedAt: Date.now(),
          cbnCeiling: cbnCeilingApplies,
        };
        const challengeSaved = await saveSession(req);
        if (challengeSaved !== "ok") {
          res.status(503).json({
            message: "Verification service temporarily unavailable. Please try again in a moment.",
          });
          return;
        }

        logSecurityEvent("unauthorized_access", {
          userId: user.id,
          ipAddress: getClientIp(req),
          // Report which check fired. `isNewDevice` alone no longer identifies the reason.
          details: bindingStepUp
            ? `New-device takeover requested: bound ${existingDevice!.slice(0, 12)}… vs ${deviceId!.slice(0, 12)}… — email code sent`
            : accountState === "PENDING_REACTIVATION"
              ? "PENDING_REACTIVATION login (admin cleared this device binding) — email code sent"
              : `Unrecognised device (${recognition.reason ?? "no reason recorded"}) — email code sent`,
          endpoint: "/api/auth/login",
        }).catch(() => {});
        { res.status(202).json({
          code: "REQUIRES_REACTIVATION",
          userId: user.id,
          maskedEmail: maskEmail(user.email!),
          // Tells the clients whether to show the CBN ₦20,000 notice.
          cbnCeiling: cbnCeilingApplies,
          message: bindingStepUp || recognitionStepUp
            ? "New device detected. We've sent a 6-digit code to your email to confirm it's you."
            : "Your account requires identity verification. A code has been sent to your email.",
        }); return; }
      }

      /*
       * Bootstrap the super-admin from `ADMIN_EMAIL`, once. There is no default address; without
       * the variable no one is granted admin. The grant is audited.
       */
      const configuredAdminEmail = (process.env.ADMIN_EMAIL ?? "").trim().toLowerCase();
      if (
        configuredAdminEmail &&
        user.email?.toLowerCase() === configuredAdminEmail &&
        (!user.isAdmin || !user.isSuperAdmin)
      ) {
        await db.update(users).set({ isAdmin: true, isSuperAdmin: true }).where(eq(users.id, user.id));
        user.isAdmin = true;
        user.isSuperAdmin = true;
        logSecurityEvent("admin_privilege_bootstrapped", {
          userId: user.id,
          ipAddress: getClientIp(req),
          severity: "high",
          endpoint: "/api/auth/login",
          details: "isAdmin+isSuperAdmin granted because the account matches ADMIN_EMAIL",
        }).catch(() => {});
      }

      // New session id on authentication, to prevent session fixation.
      const regenerated = await regenerateSession(req);
      if (regenerated !== "ok") {
        { res.status(503).json({ message: "Login service temporarily unavailable. Please try again in a moment." }); return; }
      }

      req.session.userId = user.id;
      req.session.authProvider = "local";
      /*
       * Risk-based face check (identity/verificationRoutes.ts). Not on ordinary sign-ins: only when
       * this one succeeded after wrong passwords from a network the account hasn't used, or the
       * fraud engine already rates the account HIGH. The customer can sign in and look around; the
       * first payment or security change asks for a quick face check.
       */
      if (
        (recognition.newNetwork && Number((user as any).passwordAttempts ?? 0) >= 2) ||
        (user as any).riskRating === "HIGH"
      ) {
        flagSessionForVerification(req, "SUSPICIOUS_SIGN_IN");
      }

      // Persist the session before device binding and before res.json(), so a second device
      // cannot log in before this one is bound.
      const saveResult = await saveSession(req);
      if (saveResult !== "ok") {
        // Session not persisted. Returning success would give 401 on every later call.
        { res.status(503).json({ message: "Login service temporarily unavailable. Please try again in a moment." }); return; }
      }

      await retireForeignBearerFamily(req, user.id, "/api/auth/login");

      if (justUnlocked) {
        // The device the face check was done on becomes the account's device; CBN ₦20,000 / 24 h applies.
        await db.execute(sql`
          UPDATE users SET account_state = 'ACTIVE',
                 reactivation_limit_until = GREATEST(COALESCE(reactivation_limit_until, now()), now() + interval '24 hours'),
                 restricted_limit_reason = 'NEW_DEVICE'
           WHERE id = ${user.id}
        `);
        logSecurityEvent("session_revoked", {
          userId: user.id,
          ipAddress: getClientIp(req),
          details: "Signed in after unlocking Emergency Lock with a face check — device bound, CBN 24h ₦20k limit applied",
          endpoint: "/api/auth/login",
        }).catch(() => {});
      }

      // CBN: bind the device and end all other sessions before responding, to avoid a race with a
      // concurrent login. Also issues this device's HMAC request-signing secret (see
      // requestSigning.ts), returned below and never stored raw.
      let signingSecret: string | null = null;
      if (deviceId) {
        try {
          const bound = await bindDeviceAndKillOtherSessions(user.id, deviceId, req.session.id);
          signingSecret = bound.signingSecret;
        } catch (_) {}
      }

      /*
       * Record the device and network, only after a successful login so a failed guess cannot
       * teach the account an attacker's device. Best-effort.
       */
      try {
        await db
          .update(users)
          .set({
            knownDeviceHashes: rememberDevice((user as any).knownDeviceHashes ?? null, deviceHash),
            lastDeviceHash: deviceHash,
            lastLoginIp: getClientIp(req) ?? null,
            lastLoginIpPrefix: currentIpPrefix,
            lastLoginAt: new Date(),
          })
          .where(eq(users.id, user.id));
        if (recognition.newDevice && !recognition.stepUpRequired) {
          logSecurityEvent("device_recognised", {
            userId: user.id,
            ipAddress: getClientIp(req),
            details: `Device ${deviceHash.slice(0, 12)}… recorded as known (${recognition.reason ?? "baseline"})`,
          }).catch(() => {});
        }
      } catch (_) {}

      // Track the active session (best-effort).
      try {
        const ua = (req.headers["user-agent"] as string | undefined) ?? "Unknown";
        const ip = getClientIp(req);
        await db.insert(activeSessions).values({
          userId: user.id,
          sessionToken: req.session.id,
          deviceInfo: describeSessionDevice(req.headers),
          // Set only at session creation and never updated, so a session cannot relabel itself.
          deviceModel: deviceModelFromHeaders(req.headers),
          ipAddress: ip,
        });
      } catch (_) {}

      // Login security alert (non-blocking).
      if (!user.isAdmin && !user.isSuperAdmin) {
        const ip = getClientIp(req) || "Unknown";
        // A readable device name, not the HTTP library ("okhttp/4.12.0").
        const ua = describeSignInDevice(req.headers).slice(0, 80);
        const time = new Date().toLocaleString("en-NG", { timeZone: "Africa/Lagos" });
        if (user.email) {
          sendEmail({
            from: emailConfig.securityFrom,
            to: user.email,
            subject: "New Sign-In to Your PulsePay Account",
            html: loginAlertEmailHtml(user.firstName || "there", ua, ip, time),
          }).catch(() => {});
        }
        if (user.phone) {
          sendSms(user.phone, smsLoginAlert(time)).catch(() => {});
        }
      }
      user = await releaseSkippedPhoneStep(user as any);
      const safeUser = toSafeUser(user as any);

      /*
       * For an admin, return proof that the password factor succeeded. The admin portal is on
       * another origin where Safari drops the cookie (see admin-token.ts). Valid 10 minutes and
       * purpose-scoped. Null when SESSION_SECRET is too weak to sign with.
       */
      const adminChallengeToken =
        user.isAdmin || user.isSuperAdmin ? issueAdminChallengeToken(user.id) : null;

      res.json({
        ...safeUser,
        // Same grant-aware limits as the other user endpoints, so the badge is right immediately.
        effectiveLimits: effectiveLimitsPayload(user as any),
        ...(adminChallengeToken ? { adminChallengeToken } : {}),
        // Returned once, when the device is bound. The client keeps it in the Keychain / Android
        // Keystore to sign money-moving requests (see requestSigning.ts).
        ...(signingSecret ? { requestSigningSecret: signingSecret } : {}),
      });
    } catch (err: any) {
      console.error("Login error:", err);
      res.status(500).json({ message: "Login failed. Please try again." });
    }
  });

  /*
   * Biometric quick sign-in. See biometricAuth.ts: a client's biometric result alone is not
   * evidence, so a device-bound token is required. The token replaces only the password factor;
   * redemption runs every post-password login check, and debits still need the transaction PIN.
   */

  /**
   * POST /api/auth/biometric/enroll  { deviceId }
   *
   * Needs recent activity as well as a session, because the credential can later replace the password.
   */
  app.post("/api/auth/biometric/enroll", isLocalAuthenticated, requireRecentActivity, async (req: any, res) => {
    try {
      const userId = req.session?.userId as string | undefined;
      if (!userId) { res.status(401).json({ message: "Not authenticated" }); return; }

      const deviceId = typeof req.body?.deviceId === "string" ? req.body.deviceId.trim() : "";
      if (!deviceId) {
        res.status(400).json({ code: "DEVICE_ID_REQUIRED", message: "A device identifier is required." });
        return;
      }

      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user) { res.status(401).json({ message: "Not authenticated" }); return; }

      // An account that cannot log in normally must not get a credential that skips the password.
      if (user.isSuspended || user.isLoginBlocked || user.requiresFacialVerification || !user.isVerified) {
        res.status(403).json({
          code: "BIOMETRIC_ENROLMENT_REFUSED",
          message: "Biometric sign-in is not available on this account right now.",
        });
        return;
      }

      // Only the bound device may enrol (one-account-one-device).
      if (user.boundDeviceId && user.boundDeviceId !== deviceId) {
        res.status(403).json({
          code: "DEVICE_NOT_BOUND",
          message: "Biometric sign-in can only be set up on your registered device.",
        });
        return;
      }

      const issued = await issueBiometricToken(userId, deviceId);

      logSecurityEvent("biometric_login_enrolled", {
        userId,
        ipAddress: getClientIp(req),
        endpoint: "/api/auth/biometric/enroll",
        details: `Biometric quick sign-in enrolled for device ${deviceId.slice(0, 12)}…`,
      }).catch(() => {});

      // The raw token is returned exactly once and is never logged.
      res.json({ token: issued.token, expiresAt: issued.expiresAt.toISOString() });
    } catch (err: any) {
      console.error("biometric enroll error:", err);
      res.status(500).json({ message: "Could not set up biometric sign-in. Please try again." });
    }
  });

  /**
   * POST /api/auth/biometric/login  { token, deviceId }
   *
   * Uses the same `authLimiter` as the password path, since it is a sign-in path.
   */
  app.post("/api/auth/biometric/login", authLimiter, async (req: any, res) => {
    try {
      const token = typeof req.body?.token === "string" ? req.body.token : "";
      const deviceId = typeof req.body?.deviceId === "string" ? req.body.deviceId.trim() : "";

      // One response for every failure, so an attacker cannot tell which part of a guess was right.
      const refuse = () => {
        res.status(401).json({
          code: "BIOMETRIC_TOKEN_INVALID",
          message: "Please sign in with your password.",
        });
      };

      if (!token || !deviceId) { refuse(); return; }

      const outcome = await redeemBiometricToken(token, deviceId);
      if (!outcome.ok) {
        logSecurityEvent("biometric_login_refused", {
          ipAddress: getClientIp(req),
          endpoint: "/api/auth/biometric/login",
          severity: outcome.reason === "device_mismatch" ? "high" : "low",
          details: `Biometric sign-in refused (${outcome.reason})`,
        }).catch(() => {});
        refuse();
        return;
      }

      const [user] = await db.select().from(users).where(eq(users.id, outcome.userId));
      if (!user) { refuse(); return; }

      /*
       * Re-run every post-password check an ordinary login performs, so an old token cannot carry
       * a customer past a later suspension or facial requirement. On failure the token is revoked.
       */
      if (user.isSuspended || user.isLoginBlocked || user.requiresFacialVerification || !user.isVerified || (user as any).securityRestriction === "EMERGENCY_LOCK") {
        await revokeBiometricToken(user.id);
        res.status(403).json({
          code: "BIOMETRIC_UNAVAILABLE",
          message: "Please sign in with your password to continue.",
        });
        return;
      }

      // `redeemBiometricToken` checked the token's device; this checks the account's current binding.
      if (user.boundDeviceId && user.boundDeviceId !== deviceId) {
        await revokeBiometricToken(user.id);
        res.status(403).json({
          code: "BIOMETRIC_UNAVAILABLE",
          message: "Please sign in with your password to continue.",
        });
        return;
      }

      // New session id on authentication, as on the password path.
      const regenerated = await regenerateSession(req);
      if (regenerated !== "ok") {
        res.status(503).json({ message: "Login service temporarily unavailable. Please try again in a moment." });
        return;
      }
      req.session.userId = user.id;
      req.session.authProvider = "local";
      const saved = await saveSession(req);
      if (saved !== "ok") {
        res.status(503).json({ message: "Login service temporarily unavailable. Please try again in a moment." });
        return;
      }

      await retireForeignBearerFamily(req, user.id, "/api/auth/biometric/login");

      let signingSecret: string | null = null;
      try {
        const bound = await bindDeviceAndKillOtherSessions(user.id, deviceId, req.session.id);
        signingSecret = bound.signingSecret;
      } catch (_) {}

      try {
        await db
          .update(users)
          .set({ lastLoginIp: getClientIp(req) ?? null, lastLoginAt: new Date() })
          .where(eq(users.id, user.id));
        await db.insert(activeSessions).values({
          userId: user.id,
          sessionToken: req.session.id,
          deviceInfo: describeSessionDevice(req.headers),
          // Pinned once, at session creation. See the note at the password-login insert.
          deviceModel: deviceModelFromHeaders(req.headers),
          ipAddress: getClientIp(req),
        });
      } catch (_) {}

      logSecurityEvent("biometric_login_success", {
        userId: user.id,
        ipAddress: getClientIp(req),
        endpoint: "/api/auth/biometric/login",
        details: "Signed in with biometric quick sign-in",
      }).catch(() => {});

      // Return the rotated token. If the client fails to store it, it falls back to the password.
      res.json({
        ...toSafeUser((await releaseSkippedPhoneStep(user as any)) as any),
        biometricToken: outcome.rotated.token,
        biometricTokenExpiresAt: outcome.rotated.expiresAt.toISOString(),
        ...(signingSecret ? { requestSigningSecret: signingSecret } : {}),
      });
    } catch (err: any) {
      console.error("biometric login error:", err);
      res.status(500).json({ message: "Login failed. Please try again." });
    }
  });

  /** POST /api/auth/biometric/revoke: turn quick sign-in off. */
  app.post("/api/auth/biometric/revoke", isLocalAuthenticated, async (req: any, res) => {
    try {
      const userId = req.session?.userId as string | undefined;
      if (!userId) { res.status(401).json({ message: "Not authenticated" }); return; }
      await revokeBiometricToken(userId);
      logSecurityEvent("biometric_login_revoked", {
        userId,
        ipAddress: getClientIp(req),
        endpoint: "/api/auth/biometric/revoke",
        details: "Biometric quick sign-in disabled",
      }).catch(() => {});
      res.json({ success: true });
    } catch (err: any) {
      console.error("biometric revoke error:", err);
      res.status(500).json({ message: "Could not turn off biometric sign-in." });
    }
  });

  /** GET /api/auth/biometric/status: whether quick sign-in is enrolled. */
  app.get("/api/auth/biometric/status", isLocalAuthenticated, async (req: any, res) => {
    try {
      const userId = req.session?.userId as string | undefined;
      if (!userId) { res.status(401).json({ message: "Not authenticated" }); return; }
      const status = await biometricEnrolmentStatus(userId);
      res.json({
        enrolled: status.enrolled,
        expiresAt: status.expiresAt?.toISOString() ?? null,
      });
    } catch (err: any) {
      console.error("biometric status error:", err);
      res.status(500).json({ message: "Could not read biometric sign-in status." });
    }
  });

  /*
   * Biometric approval in place of the 4-digit transaction PIN (transfers, card funding, card
   * reveal and termination). A separate credential from quick sign-in; see biometricPin.ts.
   * The long-lived payment token is only sent to these endpoints; a debit carries a single-use
   * 90-second grant.
   */

  /**
   * POST /api/auth/biometric/pin/enroll  { deviceId, pin }
   *
   * Turn on biometric payment approval. Requires the current PIN, checked through
   * `checkPinForDebit` so the same lockout and attempt counter apply as for a transfer.
   */
  app.post("/api/auth/biometric/pin/enroll", isLocalAuthenticated, async (req: any, res) => {
    try {
      const userId = req.session?.userId as string | undefined;
      if (!userId) { res.status(401).json({ message: "Not authenticated" }); return; }

      const deviceId = typeof req.body?.deviceId === "string" ? req.body.deviceId.trim() : "";
      if (!deviceId) {
        res.status(400).json({ code: "DEVICE_ID_REQUIRED", message: "A device identifier is required." });
        return;
      }

      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user) { res.status(401).json({ message: "Not authenticated" }); return; }

      // An account not in good standing must not get a credential that authorises debits.
      if (user.isSuspended || user.isLoginBlocked || user.requiresFacialVerification || !user.isVerified) {
        res.status(403).json({
          code: "BIOMETRIC_ENROLMENT_REFUSED",
          message: "Biometric payment approval is not available on this account right now.",
        });
        return;
      }

      // Only the bound device may enrol (one-account-one-device).
      if (user.boundDeviceId && user.boundDeviceId !== deviceId) {
        res.status(403).json({
          code: "DEVICE_NOT_BOUND",
          message: "Biometric payment approval can only be set up on your registered device.",
        });
        return;
      }

      // The real money-out gate, including lockout and attempt counting.
      const gate = await checkPinForDebit(userId, req.body?.pin, { ctx: pinContextOf(req) });
      if (!gate.ok) {
        res.status(gate.status).json(gate.body);
        return;
      }

      const issued = await issueTxnBiometricToken(userId, deviceId);

      logSecurityEvent("txn_biometric_enrolled", {
        userId,
        ipAddress: getClientIp(req),
        endpoint: "/api/auth/biometric/pin/enroll",
        severity: "medium",
        details:
          `Biometric approval for transaction PIN enabled for device ${deviceId.slice(0, 12)}… ` +
          `(expires ${issued.expiresAt.toISOString()})`,
      }).catch(() => {});

      // The raw token is returned exactly once and is never logged.
      res.json({ token: issued.token, expiresAt: issued.expiresAt.toISOString() });
    } catch (err: any) {
      console.error("txn biometric enroll error:", err);
      res.status(500).json({ message: "Could not enable biometric approval. Please try again." });
    }
  });

  /**
   * POST /api/auth/biometric/pin/authorize  { token, deviceId, scope }
   *
   * Exchange the device-held payment token for a single-use 90-second grant, and rotate the token.
   * `scope` must be on a fixed list, and the grant authorises only that action. Rate-limited
   * because each call does a lookup and a write.
   */
  app.post("/api/auth/biometric/pin/authorize", authLimiter, isLocalAuthenticated, async (req: any, res) => {
    try {
      const userId = req.session?.userId as string | undefined;
      if (!userId) { res.status(401).json({ message: "Not authenticated" }); return; }

      const token = typeof req.body?.token === "string" ? req.body.token : "";
      const deviceId = typeof req.body?.deviceId === "string" ? req.body.deviceId.trim() : "";
      const scope = req.body?.scope;

      if (!isTxnBiometricScope(scope)) {
        res.status(400).json({
          code: "BIOMETRIC_SCOPE_INVALID",
          message: "Unsupported authorisation scope.",
        });
        return;
      }

      // One response for every credential failure; the client falls back to the PIN.
      const refuse = () => {
        res.status(401).json({
          code: "BIOMETRIC_AUTH_UNAVAILABLE",
          message: "Please confirm with your transaction PIN.",
        });
      };

      if (!token || !deviceId) { refuse(); return; }

      const outcome = await redeemTxnBiometricToken(token, deviceId);
      if (!outcome.ok) {
        logSecurityEvent("txn_biometric_refused", {
          userId,
          ipAddress: getClientIp(req),
          endpoint: "/api/auth/biometric/pin/authorize",
          severity: outcome.reason === "device_mismatch" ? "high" : "low",
          details: `Biometric payment approval refused (${outcome.reason}) for scope ${scope}`,
        }).catch(() => {});
        refuse();
        return;
      }

      /*
       * The token must belong to the session's account, or the grant could authorise a debit from
       * the wrong wallet. A mismatch is treated as compromise and the token is revoked.
       */
      if (outcome.userId !== userId) {
        await revokeTxnBiometricToken(outcome.userId).catch(() => {});
        logSecurityEvent("txn_biometric_refused", {
          userId,
          ipAddress: getClientIp(req),
          endpoint: "/api/auth/biometric/pin/authorize",
          severity: "critical",
          details:
            "Biometric payment token presented by a session belonging to a different " +
            "account — credential destroyed",
        }).catch(() => {});
        refuse();
        return;
      }

      // Re-run the enrolment standing checks at spend time. On failure the token is revoked.
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user || user.isSuspended || user.isLoginBlocked || user.requiresFacialVerification || !user.isVerified) {
        await revokeTxnBiometricToken(userId).catch(() => {});
        refuse();
        return;
      }
      if (user.boundDeviceId && user.boundDeviceId !== deviceId) {
        await revokeTxnBiometricToken(userId).catch(() => {});
        refuse();
        return;
      }

      /*
       * Bind the grant to the amount the customer was shown, if the client sends one.
       * Card reveal/terminate and older app builds send none, giving an amount-free grant.
       * See `TxnBiometricGrantRecord.amount`.
       */
      const requestedAmount = Number((req.body as { amount?: unknown })?.amount);
      const boundAmount = Number.isFinite(requestedAmount) && requestedAmount > 0
        ? requestedAmount
        : null;

      const grant = issueTxnBiometricGrant(req.session, scope, deviceId, new Date(), boundAmount);

      /*
       * Save the session before returning the nonce. The client fires the debit immediately and
       * would otherwise find no grant. Returns 503 if the grant could not be stored.
       */
      const grantSaved = await saveSession(req);
      if (grantSaved !== "ok") {
        res.status(503).json({
          message: "Please try again in a moment.",
        });
        return;
      }

      /*
       * Set the step-up stamp as a typed PIN does, or `requireRecentActivity` would refuse the
       * payment on a session idle for more than five minutes.
       */
      req.session.stepUpVerifiedAt = Date.now();

      logSecurityEvent("txn_biometric_authorized", {
        userId,
        ipAddress: getClientIp(req),
        endpoint: "/api/auth/biometric/pin/authorize",
        severity: "low",
        details: `Biometric approval granted for ${scope}`,
      }).catch(() => {});

      // Return the grant and the rotated token. If the client fails to store it, it falls back to the PIN.
      res.json({
        biometricAuthorization: grant.nonce,
        expiresAt: grant.expiresAt.toISOString(),
        expiresInMs: TXN_BIOMETRIC_GRANT_TTL_MS,
        scope,
        token: outcome.rotated.token,
        tokenExpiresAt: outcome.rotated.expiresAt.toISOString(),
      });
    } catch (err: any) {
      console.error("txn biometric authorize error:", err);
      res.status(500).json({ message: "Could not approve with biometrics. Use your transaction PIN." });
    }
  });

  /**
   * POST /api/auth/biometric/pin/revoke: turn biometric payment approval off.
   *
   * Not gated on the PIN or recent activity, because turning it off only makes the account safer.
   */
  app.post("/api/auth/biometric/pin/revoke", isLocalAuthenticated, async (req: any, res) => {
    try {
      const userId = req.session?.userId as string | undefined;
      if (!userId) { res.status(401).json({ message: "Not authenticated" }); return; }
      await revokeTxnBiometricToken(userId);
      // Drop any grant in flight so no payment can be approved after switching off.
      if (req.session) req.session.txnBiometricGrant = null;
      logSecurityEvent("txn_biometric_revoked", {
        userId,
        ipAddress: getClientIp(req),
        endpoint: "/api/auth/biometric/pin/revoke",
        severity: "medium",
        details: "Biometric approval for transaction PIN disabled",
      }).catch(() => {});
      res.json({ success: true });
    } catch (err: any) {
      console.error("txn biometric revoke error:", err);
      res.status(500).json({ message: "Could not turn off biometric approval." });
    }
  });

  /** GET /api/auth/biometric/pin/status: whether biometric approval is enrolled. */
  app.get("/api/auth/biometric/pin/status", isLocalAuthenticated, async (req: any, res) => {
    try {
      const userId = req.session?.userId as string | undefined;
      if (!userId) { res.status(401).json({ message: "Not authenticated" }); return; }
      const status = await txnBiometricEnrolmentStatus(userId);
      res.json({ enrolled: status.enrolled, expiresAt: status.expiresAt?.toISOString() ?? null });
    } catch (err: any) {
      console.error("txn biometric status error:", err);
      res.status(500).json({ message: "Could not read biometric approval status." });
    }
  });

  /*
   * WebAuthn passkey approval in place of the transaction PIN on web (see webauthn.ts). An assertion
   * yields a scoped, single-use grant, checked after the lockout and the "no PIN" refusal.
   */

  /**
   * GET /api/auth/webauthn/register/options: step 1 of registering a passkey.
   *
   * Requires recent activity as well as a session, because the passkey can later authorise payments.
   */
  app.get(
    "/api/auth/webauthn/register/options",
    isLocalAuthenticated,
    requireRecentActivity,
    async (req: any, res) => {
      try {
        const userId = req.session?.userId as string | undefined;
        if (!userId) { res.status(401).json({ message: "Not authenticated" }); return; }
        const [user] = await db.select().from(users).where(eq(users.id, userId));
        if (!user?.email) { res.status(401).json({ message: "Not authenticated" }); return; }

        const options = await beginRegistration(userId, user.email);
        // The challenge must survive to step 2, and the session is the only per-customer storage here.
        req.session.webauthnRegChallenge = options.challenge;
        const saved = await saveSession(req);
        if (saved !== "ok") {
          res.status(503).json({ message: "Please try again in a moment." });
          return;
        }
        res.json(options);
      } catch (err: any) {
        console.error("webauthn register-options error:", err);
        res.status(500).json({ message: "Could not start passkey registration. Please try again." });
      }
    },
  );

  /**
   * POST /api/auth/webauthn/register/verify: step 2, and the only step that requires the current
   * transaction PIN, checked through `checkPinForDebit` with its lockout and attempt counting.
   */
  app.post(
    "/api/auth/webauthn/register/verify",
    isLocalAuthenticated,
    requireRecentActivity,
    async (req: any, res) => {
      try {
        const userId = req.session?.userId as string | undefined;
        if (!userId) { res.status(401).json({ message: "Not authenticated" }); return; }

        const challenge = req.session?.webauthnRegChallenge as string | undefined;
        if (!challenge) {
          res.status(400).json({
            code: "WEBAUTHN_CHALLENGE_MISSING",
            message: "Your registration attempt expired. Please start again.",
          });
          return;
        }

        const gate = await checkPinForDebit(userId, req.body?.pin, { ctx: pinContextOf(req) });
        if (!gate.ok) {
          res.status(gate.status).json(gate.body);
          return;
        }

        const deviceLabel =
          typeof req.body?.deviceLabel === "string" ? req.body.deviceLabel.trim().slice(0, 120) : null;

        const result = await completeRegistration(userId, req.body?.credential, challenge, deviceLabel);
        delete req.session.webauthnRegChallenge;

        if (!result.ok) {
          logSecurityEvent("webauthn_refused", {
            userId,
            ipAddress: getClientIp(req),
            endpoint: "/api/auth/webauthn/register/verify",
            details: `Passkey registration failed (${result.reason})`,
          }).catch(() => {});
          res.status(400).json({
            code: "WEBAUTHN_REGISTRATION_FAILED",
            message: "Could not register this passkey. Please try again.",
          });
          return;
        }

        logSecurityEvent("webauthn_registered", {
          userId,
          ipAddress: getClientIp(req),
          endpoint: "/api/auth/webauthn/register/verify",
          severity: "medium",
          details: `Passkey registered${result.deviceLabel ? ` (${result.deviceLabel})` : ""}`,
        }).catch(() => {});

        res.json({ success: true, deviceLabel: result.deviceLabel });
      } catch (err: any) {
        console.error("webauthn register-verify error:", err);
        res.status(500).json({ message: "Could not register this passkey. Please try again." });
      }
    },
  );

  /**
   * GET /api/auth/webauthn/authorize/options?scope=...: begin a step-up.
   *
   * An unrecognised `scope` is refused, so a client bug shows as an error rather than a grant nothing can spend.
   */
  app.get("/api/auth/webauthn/authorize/options", isLocalAuthenticated, async (req: any, res) => {
    try {
      const userId = req.session?.userId as string | undefined;
      if (!userId) { res.status(401).json({ message: "Not authenticated" }); return; }

      const scope = req.query?.scope;
      if (!isWebauthnScope(scope)) {
        res.status(400).json({ code: "WEBAUTHN_SCOPE_INVALID", message: "Unsupported authorisation scope." });
        return;
      }

      const options = await beginAuthorization(userId);
      if (!options) {
        // Nothing enrolled. Not an error; the client shows the PIN pad.
        res.status(404).json({ code: "WEBAUTHN_NOT_ENROLLED", message: "No passkey is registered." });
        return;
      }

      req.session.webauthnAuthChallenge = { challenge: options.challenge, scope };
      const saved = await saveSession(req);
      if (saved !== "ok") {
        res.status(503).json({ message: "Please try again in a moment." });
        return;
      }
      res.json(options);
    } catch (err: any) {
      console.error("webauthn authorize-options error:", err);
      res.status(500).json({ message: "Could not start passkey verification. Please try again." });
    }
  });

  /**
   * POST /api/auth/webauthn/authorize/verify: verify the assertion and mint the single-use 90-second
   * grant. This is the only place it is minted; the debit carries the nonce as `webauthnAuthorization`.
   */
  app.post("/api/auth/webauthn/authorize/verify", isLocalAuthenticated, async (req: any, res) => {
    try {
      const userId = req.session?.userId as string | undefined;
      if (!userId) { res.status(401).json({ message: "Not authenticated" }); return; }

      const pending = req.session?.webauthnAuthChallenge as { challenge: string; scope: string } | undefined;
      if (!pending?.challenge || !isWebauthnScope(pending.scope)) {
        res.status(400).json({
          code: "WEBAUTHN_CHALLENGE_MISSING",
          message: "Please confirm with your transaction PIN.",
        });
        return;
      }

      const refuse = () => {
        res.status(401).json({
          code: "WEBAUTHN_AUTH_FAILED",
          message: "Please confirm with your transaction PIN.",
        });
      };

      const result = await completeAuthorization(userId, req.body?.credential, pending.challenge);
      delete req.session.webauthnAuthChallenge;

      if (!result.ok) {
        logSecurityEvent("webauthn_refused", {
          userId,
          ipAddress: getClientIp(req),
          endpoint: "/api/auth/webauthn/authorize/verify",
          severity: result.reason === "counter_regressed" ? "critical" : "low",
          details: `Passkey step-up refused (${result.reason}) for scope ${pending.scope}`,
        }).catch(() => {});
        refuse();
        return;
      }

      // Re-check account standing on every use, as the mobile biometric endpoint does.
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user || user.isSuspended || user.isLoginBlocked || user.requiresFacialVerification || !user.isVerified) {
        refuse();
        return;
      }

      const grant = issueWebauthnGrant(req.session, pending.scope as any);

      // Set the idle step-up stamp, as a typed PIN or a mobile biometric grant does.
      req.session.stepUpVerifiedAt = Date.now();

      logSecurityEvent("webauthn_authorized", {
        userId,
        ipAddress: getClientIp(req),
        endpoint: "/api/auth/webauthn/authorize/verify",
        severity: "low",
        details: `Passkey step-up granted for ${pending.scope}`,
      }).catch(() => {});

      res.json({
        webauthnAuthorization: grant.nonce,
        expiresAt: grant.expiresAt.toISOString(),
        expiresInMs: WEBAUTHN_GRANT_TTL_MS,
        scope: pending.scope,
      });
    } catch (err: any) {
      console.error("webauthn authorize-verify error:", err);
      res.status(500).json({ message: "Could not verify your passkey. Please use your transaction PIN." });
    }
  });

  /**
   * POST /api/auth/webauthn/revoke: turn passkey step-up off.
   *
   * Not gated on the PIN or recent activity, because turning it off only makes the account safer.
   */
  app.post("/api/auth/webauthn/revoke", isLocalAuthenticated, async (req: any, res) => {
    try {
      const userId = req.session?.userId as string | undefined;
      if (!userId) { res.status(401).json({ message: "Not authenticated" }); return; }
      await revokeWebauthnCredential(userId);
      if (req.session) req.session.webauthnGrant = null;
      logSecurityEvent("webauthn_revoked", {
        userId,
        ipAddress: getClientIp(req),
        endpoint: "/api/auth/webauthn/revoke",
        severity: "medium",
        details: "Passkey step-up disabled",
      }).catch(() => {});
      res.json({ success: true });
    } catch (err: any) {
      console.error("webauthn revoke error:", err);
      res.status(500).json({ message: "Could not turn off passkey step-up." });
    }
  });

  /** GET /api/auth/webauthn/status: whether passkey step-up is enrolled. */
  app.get("/api/auth/webauthn/status", isLocalAuthenticated, async (req: any, res) => {
    try {
      const userId = req.session?.userId as string | undefined;
      if (!userId) { res.status(401).json({ message: "Not authenticated" }); return; }
      const status = await webauthnEnrolmentStatus(userId);
      res.json({
        enrolled: status.enrolled,
        deviceLabel: status.deviceLabel,
        registeredAt: status.registeredAt?.toISOString() ?? null,
      });
    } catch (err: any) {
      console.error("webauthn status error:", err);
      res.status(500).json({ message: "Could not read passkey status." });
    }
  });

  // Forgot password: issue a token and send the email (or log a dev link outside production).
  app.post("/api/auth/forgot-password", authLimiter, async (req: any, res) => {
    try {
      const { email } = req.body;
      if (!email) { res.status(400).json({ message: "Email is required" }); return; }

      const [user] = await db.select().from(users).where(eq(users.email, email.toLowerCase().trim()));

      // Same response whether or not the email exists.
      if (!user || !user.passwordHash) {
        { res.json({ message: "If that email exists, a reset link has been sent." }); return; }
      }

      // Invalidate old tokens for this user.
      await db.update(passwordResetTokens)
        .set({ used: true })
        .where(and(eq(passwordResetTokens.userId, user.id), eq(passwordResetTokens.used, false)));

      // Email the raw token but store only its SHA-256 hash, so a database leak cannot reset passwords.
      const rawToken = crypto.randomBytes(40).toString("hex");
      const token = crypto.createHash("sha256").update(rawToken).digest("hex");
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

      await db.insert(passwordResetTokens).values({ userId: user.id, token, expiresAt, used: false });

      // APP_URL must be set in production (e.g. https://pulsepay.com.ng). Falls back to localhost locally.
      const baseUrl = process.env.APP_URL ?? `http://localhost:5000`;
      const resetLink = `${baseUrl}/reset-password?token=${rawToken}`;

      /*
       * The reset link is never returned in the response. It is only logged when email is
       * undeliverable and the environment is not production.
       */
      if (emailDeliverable()) {
        await sendEmail({
          to: user.email!,
          from: emailConfig.securityFrom,
          subject: "Reset your PulsePay password",
          html: passwordResetEmailHtml(user.firstName || "there", resetLink),
        });
        { res.json({ message: "If that email exists, a reset link has been sent." }); return; }
      }

      if (isProduction) {
        // Email is down. The response must match the success case, and the reset link is a bearer
        // credential, so it is not logged here.
        console.error("[auth] password reset email could not be delivered — no email provider configured.");
        { res.json({ message: "If that email exists, a reset link has been sent." }); return; }
      }
      // Non-production only: log the link for a developer.
      console.log(`[DEV] Password reset link: ${resetLink}`);
      { res.json({
        message: "If that email exists, a reset link has been sent.",
        dev_link: resetLink,
      }); return; }
    } catch (err: any) {
      console.error("Forgot password error:", err);
      res.status(500).json({ message: "Something went wrong. Please try again." });
    }
  });

  // Reset password: validate the token and set the new password.
  app.post("/api/auth/reset-password", authLimiter, async (req: any, res) => {
    try {
      const { token, newPassword } = req.body;
      if (!token || !newPassword) { res.status(400).json({ message: "Token and new password are required" }); return; }
      // Same policy as signup (length, a letter and a number).
      if (newPassword.length < 8) { res.status(400).json({ message: "Password must be at least 8 characters" }); return; }
      if (!/[a-zA-Z]/.test(newPassword)) { res.status(400).json({ message: "Password must contain at least one letter" }); return; }
      if (!/[0-9]/.test(newPassword)) { res.status(400).json({ message: "Password must contain at least one number" }); return; }

      // `String(token)` because `createHash().update()` throws on a non-string; a malformed token gets the usual 400.
      // Look up by the hash of the supplied token. Raw tokens are never stored.
      const tokenHash = crypto.createHash("sha256").update(String(token)).digest("hex");

      /*
       * Claim the token in one UPDATE ... RETURNING with `used = false` and expiry in the WHERE, so
       * exactly one concurrent request wins. The token is spent before the password is written: a
       * failed write costs the customer a new link but never leaves a live token behind.
       */
      const [record] = await db.update(passwordResetTokens)
        .set({ used: true })
        .where(and(
          eq(passwordResetTokens.token, tokenHash),
          eq(passwordResetTokens.used, false),
          gt(passwordResetTokens.expiresAt, new Date()),
        ))
        .returning({ id: passwordResetTokens.id, userId: passwordResetTokens.userId });

      if (!record) {
        // One message for fabricated, used and expired tokens, so a stale link reveals nothing.
        { res.status(400).json({ message: "This reset link is invalid or has expired. Please request a new one." }); return; }
      }

      const hashed = await bcrypt.hash(newPassword, 12);
      // Clear the login block too. Proving control of the inbox satisfies the brute-force block.
      await db.update(users).set({
        passwordHash: hashed,
        passwordAttempts: 0,
        isLoginBlocked: false,
        loginBlockedUntil: null,
        updatedAt: new Date(),
      }).where(eq(users.id, record.userId));
      // The claiming UPDATE above already marked the token used.

      // `applyTransferHold` below destroys every session for this user, with no `currentSid` exempted.

      // Password-changed security alert.
      let resetEmail: string | null = null;
      try {
        const [resetUser] = await db.select({ email: users.email, firstName: users.firstName }).from(users).where(eq(users.id, record.userId));
        resetEmail = resetUser?.email ?? null;
        if (resetUser?.email) {
          const time = new Date().toLocaleString("en-NG", { timeZone: "Africa/Lagos" });
          sendEmail({ to: resetUser.email, from: emailConfig.securityFrom, subject: "Your PulsePay Password Was Changed", html: passwordChangedEmailHtml(resetUser.firstName || "there", time, "Password Reset Link") }).catch(() => {});
        }
      } catch {}

      // Clear the per-email failure counter as well as the account counter, or the customer stays
      // close to a 24-hour lock after resetting.
      if (resetEmail) await clearLoginAttempts(resetEmail);

      /*
       * A reset by emailed link needs only inbox access, so it takes the cool-off hold and revokes
       * every session, including this one. The facial requirement is not cleared, so a reset cannot
       * bypass the gate a lockout imposed.
       */
      await applyTransferHold(record.userId, TRANSFER_HOLD_REASON.PASSWORD_CHANGED, { ip: getClientIp(req) });

      res.json({ message: "Password reset successfully. Please log in with your new password." });
    } catch (err: any) {
      console.error("Reset password error:", err);
      res.status(500).json({ message: "Something went wrong. Please try again." });
    }
  });

  /**
   * GET /api/auth/facial-verification/status: can this account use a facial check?
   *
   * Unauthenticated because the caller cannot sign in. An unknown id and an id with no baseline
   * return the same body, so this does not reveal whether an account exists.
   */
  app.get("/api/auth/facial-verification/status", authLimiter, async (req: any, res) => {
    const userId = typeof req.query.userId === "string" ? req.query.userId : "";
    if (!userId) {
      res.status(400).json({ message: "A user id is required" });
      return;
    }
    const available = FacialVerificationService.isAvailable();
    const eligible = available ? await FacialVerificationService.canVerify(userId).catch(() => false) : false;
    res.json({
      available,
      eligible,
      // Named so the client can explain the fallback.
      fallback: eligible ? null : "password_reset",
    });
  });

  /**
   * POST /api/auth/facial-verification: restore access with a face check after the 24-hour lockout.
   *
   * Unauthenticated, since the password no longer suffices. Uses the sign-in limiter, and the service
   * has its own per-account attempt ceiling.
   */
  app.post("/api/auth/facial-verification", authLimiter, async (req: any, res) => {
    try {
      const { userId, image } = req.body ?? {};
      if (typeof userId !== "string" || !userId || typeof image !== "string" || !image) {
        res.status(400).json({ message: "A user id and a photo are required" });
        return;
      }

      const [target] = await db
        .select({
          id: users.id,
          requiresFacialVerification: users.requiresFacialVerification,
          isSuspended: users.isSuspended,
        })
        .from(users)
        .where(eq(users.id, userId));

      // An account that needs no facial check gets the same answer as a missing one, so this does not list locked accounts.
      if (!target || !target.requiresFacialVerification) {
        res.status(409).json({
          code: "FACIAL_VERIFICATION_NOT_REQUIRED",
          message: "This account does not need face verification. Please sign in as usual.",
        });
        return;
      }

      const decision = await FacialVerificationService.verify({
        userId,
        liveImage: image,
        purpose: "ACCOUNT_UNLOCK",
        ip: getClientIp(req) ?? undefined,
      });

      if (!decision.verified) {
        res.status(401).json({
          code: decision.blockedUntil ? "FACIAL_VERIFICATION_BLOCKED" : "FACIAL_VERIFICATION_FAILED",
          message: decision.reason ?? "We could not verify your face. Please try again.",
          ...(decision.attemptsLeft !== undefined ? { attemptsLeft: decision.attemptsLeft } : {}),
          ...(decision.blockedUntil ? { blockedUntil: decision.blockedUntil.toISOString() } : {}),
        });
        return;
      }

      /*
       * Clear only the facial gate. This does not create a session (the password is still needed)
       * and does not lift a transfer cool-off hold.
       */
      await db
        .update(users)
        .set({
          requiresFacialVerification: false,
          isLoginBlocked: false,
          passwordAttempts: 0,
          loginBlockedUntil: null,
        })
        .where(eq(users.id, userId));

      res.json({
        verified: true,
        message: "Face verified. You can now sign in with your password.",
        confidence: decision.confidence,
        method: decision.method,
      });
    } catch (err: any) {
      console.error("Facial verification error:", err);
      res.status(500).json({ message: "Face verification failed. Please try again." });
    }
  });

  // CBN device reactivation, called after REQUIRES_REACTIVATION: verify the OTP, bind the new device
  // and set the 24h limit. The account comes from the session written by the password step, never
  // from the request body.
  app.post("/api/auth/reactivate", authLimiter, async (req: any, res) => {
    try {
      const { otp, deviceId } = req.body ?? {};

      const subject = resolveReactivationSubject(req.session);

      // No password step, or it went stale: refuse and record it in the audit log.
      if (!subject.userId) {
        if (req.session) delete req.session.pendingReactivation;
        logSecurityEvent("unauthorized_access", {
          userId: typeof req.body?.userId === "string" ? req.body.userId : undefined,
          ipAddress: getClientIp(req),
          severity: "high",
          details:
            (subject as { reason: string }).reason === "expired"
              ? "Device reactivation attempted after the password step expired"
              : "Device reactivation attempted with no completed password step",
          endpoint: "/api/auth/reactivate",
        }).catch(() => {});
        {
          res.status(401).json({
            code: "REACTIVATION_NOT_STARTED",
            message:
              "Please sign in with your email and password again to receive a new verification code.",
          });
          return;
        }
      }

      const userId = subject.userId;

      // Clients still send the user id. It is not trusted, but a mismatch with the session is refused.
      if (typeof req.body?.userId === "string" && req.body.userId !== userId) {
        logSecurityEvent("unauthorized_access", {
          userId,
          ipAddress: getClientIp(req),
          severity: "high",
          details: `Device reactivation body targeted ${req.body.userId} but the session belongs to ${userId}`,
          endpoint: "/api/auth/reactivate",
        }).catch(() => {});
        { res.status(401).json({ code: "REACTIVATION_NOT_STARTED", message: "Please sign in again to receive a new verification code." }); return; }
      }

      if (!otp || !deviceId) {
        { res.status(400).json({ message: "otp and deviceId are required" }); return; }
      }

      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user || !user.email) {
        { res.status(400).json({ message: "Invalid request" }); return; }
      }

      const reactivation = await completeReactivation(
        userId,
        otp.trim(),
        deviceId,
        subject.cbnCeiling,
      );
      if (!reactivation.success) {
        /*
         * A wrong or stale OTP and an unrecognised device get different answers, because in the
         * second case the code may have been correct. `isPlausibleDeviceId` lists the shapes our
         * clients emit, so an unrecognised device is most likely our fault and the copy points at support.
         */
        const unrecognisedDevice = reactivation.reason === "unrecognised_device";
        logSecurityEvent("failed_login", {
          userId,
          ipAddress: getClientIp(req),
          details: unrecognisedDevice
            ? "Device reactivation refused — device id was not a shape any client produces"
            : "Device reactivation OTP invalid or expired",
          endpoint: "/api/auth/reactivate",
        }).catch(() => {});
        if (unrecognisedDevice) {
          res.status(400).json({
            code: "DEVICE_NOT_RECOGNISED",
            message:
              "We could not register this device. Your code was not the problem. Please make sure the " +
              "app is up to date and try again — if it still fails, contact support and we will bind " +
              "this device for you.",
          });
          return;
        }
        { res.status(400).json({ code: "INVALID_OTP", message: "Verification code is invalid or has expired. Please try logging in again to receive a new code." }); return; }
      }

      // New session id, to prevent session fixation. The pending session existed before the second
      // factor was proven.
      const regenerated = await regenerateSession(req);
      if (regenerated !== "ok") {
        { res.status(503).json({ message: "Verification service temporarily unavailable. Please try again in a moment." }); return; }
      }

      // Create the session for the reactivated user.
      req.session.userId = user.id;
      req.session.authProvider = "local";
      // A new phone on a network this account hasn't used, or an account the fraud engine rates
      // HIGH: one face check before the first payment or security change from it.
      {
        const lastPrefix = (user as any).lastLoginIpPrefix ?? null;
        const nowPrefix = ipPrefix(getClientIp(req));
        if ((lastPrefix && nowPrefix && lastPrefix !== nowPrefix) || (user as any).riskRating === "HIGH") {
          flagSessionForVerification(req, "NEW_DEVICE");
        }
      }

      // Save the session before responding, as in normal login, or the dashboard's first calls get 401.
      const saveResult = await saveSession(req);
      if (saveResult !== "ok") {
        { res.status(503).json({ message: "Verification service temporarily unavailable. Please try again in a moment." }); return; }
      }

      await retireForeignBearerFamily(req, user.id, "/api/auth/reactivate");

      // Record the active session after save (best-effort).
      try {
        const ua = (req.headers["user-agent"] as string | undefined) ?? "Unknown";
        const ip = getClientIp(req);
        await db.insert(activeSessions).values({
          userId: user.id,
          sessionToken: req.session.id,
          deviceInfo: describeSessionDevice(req.headers),
          // Set only at session creation and never updated, so a session cannot relabel itself.
          deviceModel: deviceModelFromHeaders(req.headers),
          ipAddress: ip,
        });
      } catch (_) {}

      // The OTP just passed is the step-up, so record this device as recognised.
      try {
        const verifiedHash = computeDeviceHash({
          deviceId: recognitionDeviceId(req, res, deviceId),
          userAgent: req.headers["user-agent"] as string | undefined,
          acceptLanguage: req.headers["accept-language"] as string | undefined,
        });
        const [current] = await db
          .select({ knownDeviceHashes: users.knownDeviceHashes })
          .from(users)
          .where(eq(users.id, user.id));
        await db
          .update(users)
          .set({
            knownDeviceHashes: rememberDevice(current?.knownDeviceHashes ?? null, verifiedHash),
            lastDeviceHash: verifiedHash,
            lastLoginIp: getClientIp(req) ?? null,
            lastLoginIpPrefix: ipPrefix(getClientIp(req)),
            lastLoginAt: new Date(),
          })
          .where(eq(users.id, user.id));
        logSecurityEvent("device_recognised", {
          userId: user.id,
          ipAddress: getClientIp(req),
          details: `Device ${verifiedHash.slice(0, 12)}… trusted after successful OTP step-up`,
        }).catch(() => {});
      } catch (_) {}

      logSecurityEvent("session_revoked", {
        userId: user.id,
        ipAddress: getClientIp(req),
        details: "Device reactivation completed — new device bound, CBN 24h ₦20k limit applied",
        endpoint: "/api/auth/reactivate",
      }).catch(() => {});

      const { reactivationOtp: _reactivationOtp, ...rest } = user as any;
      const safeUser = toSafeUser(rest);
      res.json({
        ...safeUser,
        reactivationLimitActive: true,
        // The new device's HMAC request-signing secret (see requestSigning.ts), returned once at binding.
        ...(reactivation.signingSecret ? { requestSigningSecret: reactivation.signingSecret } : {}),
      });
    } catch (err: any) {
      console.error("Reactivation error:", err);
      res.status(500).json({ message: "Verification failed. Please try again." });
    }
  });

  /*
   * DELETE /api/auth/account: request account closure. Requires password confirmation.
   *
   * Starts the restriction-then-retention lifecycle in accountLifecycle.ts rather than erasing data;
   * transactions must be retained and are shared with counterparties. See that file for details.
   */
  app.delete("/api/auth/account", authLimiter, async (req: any, res) => {
    try {
      if (req.session?.pendingRetirementSessionId) {
        res.status(401).json({ code: "SESSION_SWITCH_PENDING", message: "Please sign in again." });
        return;
      }
      const userId = req.session?.userId || req.localUser?.id;
      if (!userId) { res.status(401).json({ message: "Not authenticated" }); return; }

      const { password, reason } = req.body ?? {};
      if (!password) { res.status(400).json({ message: "Password is required to close your account" }); return; }

      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user || !user.passwordHash) {
        { res.status(400).json({ message: "Account closure is only available for email/password accounts" }); return; }
      }

      const valid = await bcrypt.compare(password, user.passwordHash);
      if (!valid) { res.status(401).json({ message: "Incorrect password. Please try again." }); return; }

      // Refuse while the account holds money or has a payment in flight, or the funds are stranded.
      const blockers = await deletionBlockers(userId);
      if (blockers.length > 0) {
        res.status(409).json({
          code: "DELETION_BLOCKED",
          message: blockers[0]!.message,
          blockers,
        });
        return;
      }

      const { effectiveAt, alreadyRequested } = await requestDeletion({ userId, reason });

      logSecurityEvent("account_deletion_requested", {
        userId,
        ipAddress: getClientIp(req),
        details: `Closure requested; restriction effective ${effectiveAt.toISOString()}`,
        endpoint: "/api/auth/account",
      }).catch(() => {});

      /*
       * Tell the customer at the address on file before anything irreversible happens, so the owner
       * can notice and cancel a closure requested from a hijacked session.
       */
      if (user.email && !alreadyRequested) {
        const when = effectiveAt.toLocaleString("en-NG", { timeZone: "Africa/Lagos", dateStyle: "long" });
        sendEmail({
          to: user.email,
          from: emailConfig.securityFrom,
          subject: "Your PulsePay account is scheduled to close",
          html: accountClosureRequestedEmailHtml(user.firstName || "there", when),
        }).catch(() => {});
      }

      res.json({
        success: true,
        state: "DELETION_REQUESTED",
        effectiveAt,
        cancellationWindowDays: cancellationWindowDays(),
        message:
          `Your account will be closed on ${effectiveAt.toDateString()}. You can ` +
          `cancel any time before then by signing in and choosing "Keep my account".`,
      });
    } catch (err: any) {
      console.error("Account closure error:", err);
      res.status(500).json({ message: "Could not process your request. Please contact support." });
    }
  });

  /** Cancel a pending closure. */
  app.post("/api/auth/account/cancel-deletion", authLimiter, async (req: any, res) => {
    try {
      if (req.session?.pendingRetirementSessionId) {
        res.status(401).json({ code: "SESSION_SWITCH_PENDING", message: "Please sign in again." });
        return;
      }
      const userId = req.session?.userId || req.localUser?.id;
      if (!userId) { res.status(401).json({ message: "Not authenticated" }); return; }
      const cancelled = await cancelDeletion(userId);
      if (!cancelled) {
        res.status(409).json({ message: "There is no pending closure on this account." });
        return;
      }
      logSecurityEvent("account_deletion_cancelled", {
        userId,
        ipAddress: getClientIp(req),
        details: "Customer cancelled a pending account closure",
        endpoint: "/api/auth/account/cancel-deletion",
      }).catch(() => {});
      res.json({ success: true, state: "ACTIVE", message: "Your account will stay open." });
    } catch (err: any) {
      console.error("Cancel closure error:", err);
      res.status(500).json({ message: "Could not cancel. Please contact support." });
    }
  });

  /** Current lifecycle state, so the UI can show a pending closure and offer cancel. */
  app.get("/api/auth/account/deletion-status", async (req: any, res) => {
    try {
      if (req.session?.pendingRetirementSessionId) {
        res.status(401).json({ code: "SESSION_SWITCH_PENDING", message: "Please sign in again." });
        return;
      }
      const userId = req.session?.userId || req.localUser?.id;
      if (!userId) { res.status(401).json({ message: "Not authenticated" }); return; }
      res.json(await deletionStatus(userId));
    } catch (err: any) {
      res.status(500).json({ message: "Could not load account status" });
    }
  });

  // Local logout.
  app.post("/api/auth/logout", async (req: any, res) => {
    const sessionToken = req.session?.id;
    // Remove the active session record (best-effort).
    if (sessionToken) {
      try { await db.delete(activeSessions).where(eq(activeSessions.sessionToken, sessionToken)); } catch (_) {}
    }
    /*
     * Revoke any refresh-token family this session speaks for, or the app would mint a new access
     * token and stay signed in. Done before `destroy` so the session id is still available.
     * Best-effort: a failure must not stop the logout.
     */
    if (sessionToken) {
      try {
        await revokeFamiliesForSession(sessionToken, "logout");
      } catch (err) {
        console.warn("[BearerAuth] could not revoke refresh families on logout", err);
      }
    }
    req.session.destroy(() => {
      /*
       * Clear both cookies and the legacy name. A customer logout also ends any admin capability in
       * this browser.
       */
      res.clearCookie(USER_SESSION_COOKIE);
      res.clearCookie(LEGACY_SESSION_COOKIE);
      clearAdminSessionCookie(res);
      res.json({ success: true });
    });
  });

  // Verify password: re-authentication for app unlock, not for transactions.
  // Does not create a new session.
  app.post("/api/auth/verify-password", authLimiter, async (req: any, res) => {
    try {
      if (req.session?.pendingRetirementSessionId) {
        res.status(401).json({ valid: false, code: "SESSION_SWITCH_PENDING", message: "Please sign in again." });
        return;
      }
      const userId = req.session?.userId;
      if (!userId) {
        { res.status(401).json({ valid: false, message: "Session expired. Please sign in again." }); return; }
      }

      const { password } = req.body;
      if (!password) {
        { res.status(400).json({ valid: false, message: "Password is required" }); return; }
      }

      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user || !user.passwordHash) {
        { res.status(401).json({ valid: false, message: "Session expired. Please sign in again." }); return; }
      }

      /*
       * This unlocks the app lock, so it is a password oracle against a stolen session. It shares
       * the login counter and records security events, so it cannot sidestep /api/auth/login's
       * brute-force protection.
       */
      if (user.isLoginBlocked) {
        const until = user.loginBlockedUntil ? new Date(user.loginBlockedUntil) : null;
        if (!until || until.getTime() > Date.now()) {
          res.status(403).json({
            valid: false,
            code: "LOGIN_BLOCKED",
            message: "Too many failed attempts. Please sign in again to continue.",
          });
          return;
        }
      }

      const valid = await bcrypt.compare(password, user.passwordHash);
      if (!valid) {
        // Administrators are counted too.
        const newAttempts = await countFailedPasswordAttempt(user.id);
        if (newAttempts >= LOGIN_ATTEMPT_LIMIT) {
          await db.update(users).set({
            isLoginBlocked: true,
            passwordAttempts: 0,
            loginBlockedUntil: new Date(Date.now() + LOGIN_BLOCK_DURATION_MS),
          }).where(eq(users.id, user.id));
          logSecurityEvent("login_blocked", {
            userId: user.id,
            ipAddress: getClientIp(req),
            details: `Blocked after ${newAttempts} failed app-lock unlock attempts`,
            endpoint: "/api/auth/verify-password",
          }).catch(() => {});
          res.status(403).json({
            valid: false,
            code: "LOGIN_BLOCKED",
            message: "Too many failed attempts. Please sign in again to continue.",
          });
          return;
        }
        logSecurityEvent("failed_login", {
          userId: user.id,
          ipAddress: getClientIp(req),
          details: "Failed app-lock unlock attempt",
          endpoint: "/api/auth/verify-password",
        }).catch(() => {});
        { res.status(401).json({ valid: false, message: "Incorrect password. Please try again." }); return; }
      }

      // A correct password here is the same proof as a successful sign-in.
      if ((user.passwordAttempts ?? 0) > 0) {
        await db.update(users).set({ passwordAttempts: 0 }).where(eq(users.id, user.id)).catch(() => {});
      }

      res.json({ valid: true });
    } catch (err: any) {
      console.error("verify-password error:", err);
      res.status(500).json({ valid: false, message: "Could not verify. Please try again." });
    }
  });

  // Get the current local user.
  app.get("/api/auth/me", async (req: any, res) => {
    try {
      if (req.session?.pendingRetirementSessionId) {
        res.status(401).json({ code: "SESSION_SWITCH_PENDING", message: "Please sign in again." });
        return;
      }
      if (!req.session?.userId) {
        { res.status(401).json({ message: "Not authenticated" }); return; }
      }
      let [user] = await db.select().from(users).where(eq(users.id, req.session.userId));
      if (!user) { res.status(401).json({ message: "User not found" }); return; }
      user = await releaseSkippedPhoneStep(user as any);
      const safeUser = toSafeUser(user as any);
      // The mobile app hydrates its user from this endpoint, not `/api/auth/user`, so it needs
      // `effectiveLimits` too.
      res.json({ ...safeUser, effectiveLimits: effectiveLimitsPayload(user as any) });
    } catch (err) {
      res.status(500).json({ message: "Internal server error" });
    }
  });
}

/**
 * Middleware for both the configured OIDC provider and the local session.
 *
 * Bearer tokens need no branch: `bearerSessionShim` (bearerSession.ts) has already turned a verified
 * token into an express-session, so there is one authenticated path.
 */
export const isLocalAuthenticated = async (req: any, res: any, next: any) => {
  if (req.session?.pendingRetirementSessionId) {
    return res.status(401).json({ code: "SESSION_SWITCH_PENDING", message: "Please sign in again." });
  }
  // Local session auth.
  if (req.session?.userId) {
    const [user] = await db.select().from(users).where(eq(users.id, req.session.userId));
    if (user) {
      req.localUser = user;
      return next();
    }
  }
  return respondUnauthorized(req, res);
};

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
/*
 * The grant-aware limits block. Imported here rather than reimplemented so the login response and
 * `/api/auth/me` return exactly what `/api/auth/user` does — `safeUser.ts` cannot host it because
 * that module is deliberately free of anything reaching `./db`, and `limits.ts` needs a connection.
 */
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

/**
 * A new user's primary key.
 *
 * This was a non-cryptographic PRNG concatenated with the current timestamp.
 * That PRNG is seeded per process and is not designed to be unguessable, and the
 * second half was simply the clock — so identifiers created close together shared
 * a visible suffix and the random half came from a generator that is not designed
 * to be unguessable. These ids are the subject of every ownership check in the
 * system and appear in request bodies and URLs, which makes "hard to guess" a
 * security property rather than a nicety.
 *
 * `randomUUID()` is CSPRNG-backed. Existing ids keep working untouched — this
 * only governs the format of ids minted from now on.
 */
function generateId() {
  return crypto.randomUUID();
}

/**
 * The Terms version a signup is recorded against.
 *
 * A consent record without a version says the customer agreed to something, but
 * not to what — which is most of the value of having the record. Bump this when
 * /terms or /privacy changes materially.
 */
export const CURRENT_TERMS_VERSION = "2026-08-15";

/**
 * Normalise a Nigerian mobile number to `0XXXXXXXXXX`, or null if implausible.
 *
 * Phone was previously stored verbatim with no validation at all, so "0801",
 * "+234 801 234 5678" and "08012345678" were three different values for one
 * customer — and 9PSB needs one canonical number to open a wallet and to match a
 * BVN record. Accepts the four forms Nigerians actually type.
 */
export function normalizeNgPhone(input: unknown): string | null {
  const digits = String(input ?? "").replace(/\D/g, "");
  if (/^0[789]\d{9}$/.test(digits)) return digits;                       // 08012345678
  if (/^2340[789]\d{9}$/.test(digits)) return digits.slice(3);           // +234 (0) 801… — the
                                                                        // trunk 0 survives the
                                                                        // strip and is legitimate
  if (/^234[789]\d{9}$/.test(digits)) return "0" + digits.slice(3);      // 2348012345678
  if (/^[789]\d{9}$/.test(digits)) return "0" + digits;                  // 8012345678
  return null;
}

/** A deliberately loose check — the verification email is the real proof. */
export function isPlausibleEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}

/**
 * Save the session with a hard 5-second timeout.
 * Returns "ok" | "error" | "timeout".
 *
 * Without a timeout, req.session.save() never rejects when the Postgres session
 * store loses its connection (stale Neon socket) — the request handler hangs
 * forever, exhausts the connection pool, and the platform kills the process.
 *
 * Callers MUST check the return value and treat anything other than "ok" as a
 * failed login — returning success when the session was never persisted causes
 * a successful login response immediately followed by 401 on every subsequent call.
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
 * The increment is evaluated by Postgres. Both call sites used to compute
 * `(user.passwordAttempts ?? 0) + 1` from a row read before a bcrypt comparison —
 * roughly a third of a second earlier at cost 12 — so simultaneous wrong
 * passwords all read the same count and wrote the same value back, and the
 * five-attempt block never engaged. The IP limiter still capped throughput, but
 * the per-account protection, which is the one that survives an attacker changing
 * IP, did not exist under any concurrency.
 *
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
 * Issue a fresh session id, keeping the same timeout semantics as saveSession().
 *
 * Used when a session changes privilege level — a session id that existed before
 * the caller proved who they were must not be carried forward as an
 * authenticated one.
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
 * Shut down another account's token family that this sign-in arrived carrying.
 *
 * Called on every path that signs someone in, after their new session is saved. A handset
 * that still holds the previous account's bearer pair would otherwise keep authenticating
 * as that account after the new one signed in — see `foreignBearerFamily` in
 * bearerSession.ts for how. Awaited, so the old refresh token is dead before the response
 * reaches the app that might try it. Never fails the sign-in: the customer has already
 * proved who they are, and this is cleanup of someone else's credential.
 */
async function retireForeignBearerFamily(req: any, userId: string, endpoint: string): Promise<void> {
  /*
   * And the previous account's notifications. Push registrations are per handset; see
   * storage.disablePushDevicesOfOtherUsers. Best-effort: a sign-in never fails over this.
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
 * How long a customer has to enter the emailed device-verification code after
 * their password was accepted.
 *
 * Longer than the five-minute life of the code itself, so the customer always
 * sees "that code has expired, log in again" rather than a bare 401.
 */
export const REACTIVATION_CHALLENGE_TTL_MS = 15 * 60 * 1000;

/** What the session says about a device-verification attempt in progress. */
export type PendingReactivation = {
  userId: string;
  startedAt: number;
  /**
   * Whether completing this challenge carries the CBN 24-hour ₦20,000 ceiling.
   *
   * Set by the login branch that issued the challenge, which is the only place that can
   * still tell a device CHANGE from a device it merely did not recognise — see
   * `cbnCeilingApplies` there.
   */
  cbnCeiling?: boolean;
};

/**
 * Which account, if any, the caller has earned the right to reactivate.
 *
 * The only writer of `session.pendingReactivation` is the branch of
 * /api/auth/login that has just accepted a password, so a subject here means
 * "this caller proved the first factor for this account". Anything else — no
 * marker, a malformed marker, a marker older than the window — is not a subject,
 * and /api/auth/reactivate must refuse.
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
   * A marker written before this field existed has no `cbnCeiling`, and is read as `true`.
   *
   * Deliberately the cautious direction, and only for markers already in flight at the
   * moment of deploy: those challenges were issued by the old code, which would have
   * applied the ceiling, so honouring it keeps the CBN control intact across the rollout.
   * Defaulting to `false` would waive a regulatory limit for the duration of the deploy
   * window purely because of a missing key. The window is one challenge TTL wide.
   */
  return { userId, cbnCeiling: pending?.cbnCeiling !== false };
}

/**
 * Six-digit OTP from a cryptographically secure source.
 *
 * Math.random() is a fast PRNG, not a CSPRNG — its internal state can be recovered
 * from a handful of observed outputs, after which subsequent values are
 * predictable. These codes gate account creation and login, so they must come
 * from crypto. randomInt is also uniform, unlike floor(random()*range).
 */
function generateOtp(): string {
  return String(crypto.randomInt(100000, 1000000));
}

/**
 * The threshold and the lock duration are declared in loginAttempts.ts, alongside
 * the per-email counter that has to agree with them. Two copies of "five attempts,
 * then 24 hours" is precisely the drift that makes one counter block while the
 * other still reports attempts remaining.
 */

/**
 * One message for every locked-out response.
 *
 * The old copy interpolated the duration in minutes, which read as "paused for
 * 1440 minute(s)". It also promised password reset as the immediate remedy in
 * every case, which is no longer true once a facial check is required — the
 * `recovery` field on each response says which path actually applies.
 */
const LOGIN_BLOCKED_MESSAGE =
  "Too many failed sign-in attempts. For your security, sign-in is locked for 24 hours.";

function retryAfterSecondsFrom(until: Date | null): number {
  if (!until) return Math.round(LOGIN_BLOCK_DURATION_MS / 1000);
  return Math.max(1, Math.ceil((until.getTime() - Date.now()) / 1000));
}

/**
 * A real bcrypt hash of a value nothing can supply, used to equalise response
 * time between "no such account" and "wrong password". Generated once at module
 * load rather than hardcoded so it never becomes a recognisable constant.
 */
const DUMMY_PASSWORD_HASH = bcrypt.hashSync(crypto.randomBytes(32).toString("hex"), 12);

export function registerLocalAuthRoutes(app: Express) {
  // Sign up — Step 1: create unverified account + send OTP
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
      /*
       * Phone is required, and validated.
       *
       * It was previously optional and accepted verbatim with no format check, so
       * a customer could register with "0801" or nothing at all — and since 9PSB
       * needs a phone number to open a wallet, that surfaced much later as an
       * unexplained provisioning failure.
       */
      if (!normalPhone) {
        {
          res.status(400).json({
            code: "PHONE_INVALID",
            message: "Enter a valid Nigerian phone number, e.g. 0801 234 5678",
          });
          return;
        }
      }
      /*
       * Consent is enforced HERE, not only in the browser.
       *
       * The form has always had a required checkbox and the client stripped
       * `termsAccepted` out of the body before sending it, so the server had no
       * idea whether anyone had agreed to anything and nothing was recorded.
       */
      if (termsAccepted !== true) {
        {
          res.status(400).json({
            code: "TERMS_NOT_ACCEPTED",
            message: "You must accept the Terms of Service and Privacy Policy to create an account.",
          });
          return;
        }
      }

      // Strong password policy
      if (password.length < 8) { res.status(400).json({ message: "Password must be at least 8 characters" }); return; }
      if (!/[a-zA-Z]/.test(password)) { res.status(400).json({ message: "Password must contain at least one letter" }); return; }
      if (!/[0-9]/.test(password)) { res.status(400).json({ message: "Password must contain at least one number" }); return; }

      // Admin email is pre-seeded — never allow it through signup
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
         * RESUME the unverified registration instead of deleting it.
         *
         * This used to `DELETE FROM wallets` and then delete the user row. With a
         * single-screen signup that was merely wasteful; with a five-step flow it
         * is destructive — a customer who abandoned at the address step and came
         * back would silently lose their verified email, their verified phone and
         * their personal details, and be sent to step one. It also meant any row
         * that ever referenced the user id (security events, referrals) pointed at
         * a user that no longer existed.
         *
         * Re-registering now updates the details and re-issues codes, keeping the
         * same id and whatever progress was already made.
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
         * The code is issued AFTER the insert, not inside it.
         *
         * `referral_code` now carries a unique index (see
         * migrate_referral_cash.ts — without it two concurrent signups could take
         * the same code and one of them would silently stop earning referrals).
         * Generating the code inline meant a collision raised a unique violation
         * on the user INSERT itself, so a promotional code clash would fail an
         * otherwise valid registration.
         *
         * `ensureReferralCode` retries collisions internally and, in the worst
         * case, returns null — which the referral endpoint heals on first read.
         * A missing bonus code must never cost somebody their account.
         */
        await ensureReferralCode(userId);
      }

      /*
       * Issue a code per channel — two DIFFERENT codes.
       *
       * Previously one code was emailed and the same one texted, so verifying by
       * email marked the account verified and the phone was never proven. A typo'd
       * number sailed through, and every SMS alert and OTP afterwards went to a
       * stranger.
       */
      /*
       * If the verification email did not send, the signup has FAILED.
       *
       * `sendEmail` never throws, so a try/catch here catches nothing — the result
       * has to be inspected. Reporting 201 with no email delivered leaves the
       * customer holding an account they can never verify and no way to tell why,
       * which is exactly what happened.
       *
       * The user row is left in place deliberately: signup is resumable, so a
       * retry once mail is working picks up the same record rather than colliding
       * with it.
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
      // A failure to text must not fail the signup — email is the primary channel.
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
               * When the sandbox code is active, say so and say what it is.
               *
               * Phone verification is mandatory and no SMS provider is configured,
               * so without this the tester is asked for a code that was never
               * delivered and has no way to know one is being accepted. It is
               * returned rather than hidden precisely because it is not a secret —
               * pretending otherwise would be security theatre over a bypass whose
               * whole purpose is to be known.
               *
               * Null the moment any SMS provider is configured.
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

  // Sign up — Step 2: verify OTP and activate account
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
       * The legacy `otp_verifications` fallback that used to sit here is gone.
       *
       * It read a PLAINTEXT code out of that table, compared it with `===`, and
       * counted no attempts — so it was an unbounded guessing surface reachable from
       * an unauthenticated endpoint. It survived because its comment said "nothing
       * writes there any more", which was false: `/api/pin/reset-request` was still
       * writing PIN-reset codes into the same email-keyed table. That is also why it
       * had to go rather than merely being bounded — one namespace shared by a signup
       * check and a transfer-PIN reset meant a code issued for one purpose could be
       * spent on the other.
       *
       * Nothing writes that table now (the PIN reset uses the `PIN_RESET` channel of
       * `contact_verifications`), and rows there carry a ten-minute expiry which the
       * fallback checked — so every row it could ever have accepted expired long ago.
       * Removing it changes no reachable behaviour and retires the last reader of a
       * plaintext credential table.
       */
      if (!outcome.ok) {
        // Keep the legacy `OTP_EXPIRED` contract both clients already branch on,
        // while passing the remaining-attempts count the new store can provide.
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

      // Local ledger row. NOT the 9PSB account number — that needs KYC and is
      // provisioned later, from the dashboard's Generate Account action.
      await storage.createWallet(user.id);

      if (user.referredBy) {
        registerReferral(user.id, user.referredBy).catch(() => {});
      }

      /*
       * The "Welcome to PulsePay!" email is deliberately NOT sent here.
       *
       * Verifying an email address is one step of onboarding, not the end of it —
       * the customer still has to verify their phone and complete their profile
       * (date of birth + address) before the account is actually usable. Sending a
       * "welcome / account created" message the instant the email is confirmed
       * told customers their account was ready while they were still mid-signup,
       * which read as a broken flow. The welcome email now fires from
       * `POST /api/onboarding/profile`, the single point where `onboardingStep`
       * reaches COMPLETE. See artifacts/api-server/src/onboarding.ts.
       */

      /*
       * New session id on authentication.
       *
       * A session id that existed before the caller proved who they were must not
       * be carried forward as an authenticated one — that is session fixation. The
       * reactivation route already did this; the three paths that actually log
       * people in did not.
       *
       * It matters more since the reactivation flow started writing a pre-auth
       * marker into the session: from that point an unauthenticated caller can
       * legitimately hold a PulsePay session cookie, so "no cookie exists before
       * login" stopped being true. Regenerating is also simply correct — anything
       * that can plant a cookie on a victim's browser, a shared machine included,
       * otherwise ends up holding a valid session for whoever logs in next.
       */
      const regenerated = await regenerateSession(req);
      if (regenerated !== "ok") {
        { res.status(503).json({ message: "Verification service temporarily unavailable. Please try again in a moment." }); return; }
      }

      req.session.userId = user.id;
      req.session.authProvider = "local";
      /*
       * Persist the session before responding.
       *
       * This was missing here while login and test-verify both had it. The comment
       * on saveSession spells out the consequence: a success response followed by
       * 401 on every subsequent call. It mattered less when the client waited on a
       * four-second countdown before navigating; with a staged flow the next step
       * posts immediately.
       */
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
   * Test mode — auto-verify a pending user without OTP.
   *
   * This is an unauthenticated endpoint that marks an account email-verified on
   * nothing but a posted email address. It was guarded by
   * `process.env.ALLOW_TEST_MODE === "true"` alone, and the production deployment
   * was found running with that flag set — so it was live, and anyone who knew a
   * pending customer's email address could complete their signup verification
   * without ever receiving the OTP.
   *
   * `testModeAllowed` additionally requires a non-production environment, so a
   * flag copied into production is inert.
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

      // Find unverified user
      const [user] = await db.select().from(users).where(eq(users.email, normalEmail));
      if (!user) { res.status(404).json({ message: "No account found for this email." }); return; }
      if (user.isVerified) { res.status(400).json({ message: "This account is already verified." }); return; }

      // Mark user as verified
      const [updatedUser] = await db.update(users)
        .set({ isVerified: true })
        .where(eq(users.email, normalEmail))
        .returning();
      if (!updatedUser) { res.status(500).json({ message: "Failed to verify account." }); return; }

      // Create wallet
      await storage.createWallet(updatedUser.id);

      /*
       * Clean up any outstanding email code, so test mode leaves the same state a
       * real verification would. Pointed at `contact_verifications` because that is
       * where email codes actually live — this used to clear `otp_verifications`,
       * which nothing has written to since the hashed store shipped, so the cleanup
       * had silently become a no-op that left the real pending code alive.
       */
      await db.delete(contactVerifications).where(
        and(
          eq(contactVerifications.userId, updatedUser.id),
          eq(contactVerifications.channel, "EMAIL"),
        ),
      );

      /*
       * New session id on authentication.
       *
       * A session id that existed before the caller proved who they were must not
       * be carried forward as an authenticated one — that is session fixation. The
       * reactivation route already did this; the three paths that actually log
       * people in did not.
       *
       * It matters more since the reactivation flow started writing a pre-auth
       * marker into the session: from that point an unauthenticated caller can
       * legitimately hold a PulsePay session cookie, so "no cookie exists before
       * login" stopped being true. Regenerating is also simply correct — anything
       * that can plant a cookie on a victim's browser, a shared machine included,
       * otherwise ends up holding a valid session for whoever logs in next.
       */
      const regenerated = await regenerateSession(req);
      if (regenerated !== "ok") {
        { res.status(503).json({ message: "Verification service temporarily unavailable. Please try again in a moment." }); return; }
      }

      // Create authenticated session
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

  // Sign up — resend OTP (after expiry)
  // otpLimiter (5 / 10 min / IP) on TOP of authLimiter: this route re-issues an email/SMS
  // OTP, so without a send-specific throttle it is an email/SMS amplification vector aimed at
  // the platform's own providers (and inboxes) — distinct from the login-guessing authLimiter.
  app.post("/api/auth/resend-otp", authLimiter, otpLimiter, async (req: any, res) => {
    try {
      const { email } = req.body;
      const normalEmail = (email || "").toLowerCase().trim();
      if (!normalEmail) { res.status(400).json({ message: "Email is required" }); return; }

      const [user] = await db.select().from(users).where(eq(users.email, normalEmail));
      if (!user) { res.status(404).json({ message: "No account found for this email." }); return; }

      /*
       * `channel` selects which code to re-send. Defaults to email so the existing
       * clients, which send only `{ email }`, keep working unchanged.
       */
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
          // False when SMS has no configured provider. Telling the customer to
          // check their messages in that case is the one thing worse than saying
          // nothing.
          sent: issued.sent,
          undeliverable: issued.undeliverable,
          // Same reasoning as signup: a mandatory step whose code cannot be
          // delivered has to tell the tester what is being accepted instead.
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
   * POST /api/auth/verify-phone — prove possession of the phone number.
   *
   * Accepts either an authenticated session or `{ email, code }`, because the
   * customer verifies their phone during signup, when a session may not exist yet
   * (email may be verified first, or second).
   *
   * There was no phone-verification endpoint before this. Signup texted the SAME
   * code it emailed, so verifying by email marked the account verified and the
   * phone was never proven.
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

      /*
       * An unknown address gets the SAME answer as a wrong code.
       *
       * This returned `404 { message: "No account found." }`, which made an
       * unauthenticated, IP-rate-limited endpoint a direct account-existence
       * oracle: post any email with any six digits and the status code alone told
       * you whether PulsePay has a customer at that address. `/api/auth/login`
       * goes to considerable lengths to avoid exactly that — a dummy bcrypt
       * comparison purely to equalise timing — and this endpoint handed the same
       * fact over in one request.
       *
       * The reply is now indistinguishable from the ordinary wrong-code reply that
       * `verifyCode` produces below. A caller who genuinely owns the account is not
       * inconvenienced: they have a real code, and a real code on a real account
       * still succeeds.
       */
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

  // Login — rate-limited: 10 attempts per 15 minutes per IP
  app.post("/api/auth/login", authLimiter, async (req: any, res) => {
    try {
      const { email, password } = req.body;
      if (!email || !password) {
        { res.status(400).json({ message: "Email and password are required" }); return; }
      }

      const normalisedEmail = email.toLowerCase().trim();
      let [user] = await db.select().from(users).where(eq(users.email, normalisedEmail));
      if (!user || !user.passwordHash) {
        /*
         * Compare against a dummy hash before answering.
         *
         * This branch used to return immediately, while a real account fell
         * through to bcrypt.compare below. bcrypt at cost 12 takes ~250ms, so the
         * two paths were trivially distinguishable by response time and the
         * endpoint became an account-existence oracle regardless of the identical
         * message. Burning the same work here removes the signal.
         */
        await bcrypt.compare(password, DUMMY_PASSWORD_HASH).catch(() => false);
        /*
         * Count this failure and answer with the same countdown a real account
         * would get.
         *
         * This is what makes it safe to tell customers how many attempts remain.
         * The number comes from a per-email counter that exists whether or not
         * there is an account behind the address, so the response to an unknown
         * address is indistinguishable from the response to a known one — same
         * status, same shape, same countdown, same block at the same threshold.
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
       * Administrators get NO lockout exemption.
       *
       * This block used to clear `isLoginBlocked`, `passwordAttempts` and
       * `loginBlockedUntil` on EVERY login attempt by an admin, before the
       * password was checked. Combined with the admin branch further down — which
       * returned a bare 401 without counting the failure — the accounts with the
       * most authority in the system were the only ones with no brute-force
       * protection at all. An attacker who knew an admin address could guess
       * forever, at whatever rate the IP limiter allowed, and never trip a lock:
       * the counter was reset at the top of each request and never incremented at
       * the bottom. That made the super-admin the softest target on the platform.
       *
       * `/api/auth/verify-password` removed the identical exemption already and
       * says the same thing; this is the one that was left.
       *
       * An admin can still always get back in without a support ticket:
       *   • the block lapses on its own after LOGIN_BLOCK_DURATION_MS (24h);
       *   • a password reset clears it;
       *   • ADMIN_RESET_SECRET remains as break-glass.
       *
       * Locking an admin out for a day is a cost worth paying to stop the
       * highest-privilege credential in the system being guessable indefinitely.
       */

      /*
       * Brute-force login protection (regular users only).
       *
       * A block now lapses on its own. It was a permanent boolean cleared only by
       * an admin endpoint, so five typos cost a customer their account until
       * support intervened — and because /api/auth/reset-password never touched
       * the flag, the obvious self-service remedy left them still locked out with
       * no explanation. A cooling-off window is what actually stops online brute
       * force (it collapses attempt throughput) without making a forgotten
       * password an support ticket.
       *
       * A NULL loginBlockedUntil on a blocked account means an administrator
       * imposed it deliberately; that still requires an admin to lift.
       */
      /*
       * Whether a facial check is owed. DECIDED here, ANSWERED after the password.
       *
       * The two `FACIAL_VERIFICATION_REQUIRED` responses used to be sent from
       * this block, before `bcrypt.compare` ever ran — and both carry `userId` and
       * `maskedEmail`. So any unauthenticated caller who guessed an email address
       * belonging to a previously-locked account was handed that account's
       * internal id and a partial view of its email, with no password at all. A
       * user id is the join key for the rest of the API; handing it out for free
       * to whoever asks is a disclosure, and doing it on a pre-password branch
       * also re-opens the account-existence oracle this endpoint works hard to
       * close everywhere else.
       *
       * The DECISION still has to happen here, because the lapsed-lock branch
       * below clears `requiresFacialVerification`'s companion columns and the flag
       * has to be read before that write. So it is captured into a local and the
       * 403 is deferred until a correct password has been presented.
       */
      let facialOwed: null | "after_lockout" | "standing" = null;

      if (user.isLoginBlocked) {
        const until = user.loginBlockedUntil ? new Date(user.loginBlockedUntil) : null;
        if (until && until.getTime() <= Date.now()) {
          /*
           * The window has lapsed — but the password alone does not restore access.
           *
           * This is the substantive change to the lockout regime. Previously the
           * block simply self-healed and the next correct password signed the
           * caller in. That treats the passage of time as evidence, and it is not:
           * five wrong passwords means somebody was guessing, and waiting a day
           * tells us nothing about whether the person now typing the right password
           * is the account holder or the guesser who eventually found it.
           *
           * So the lockout clears the counter but leaves `requiresFacialVerification`
           * set, and this branch refuses password-only sign-in until a facial check
           * passes. The flag is only ever set when the customer can actually satisfy
           * it — see the lock branch below, which falls back to a support-recovery
           * block rather than creating a gate with no key.
           */
          await db
            .update(users)
            .set({ isLoginBlocked: false, passwordAttempts: 0, loginBlockedUntil: null })
            .where(eq(users.id, user.id));
          user = { ...user, isLoginBlocked: false, passwordAttempts: 0, loginBlockedUntil: null };

          // Noted, not answered — see `facialOwed` above.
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

      /*
       * A facial requirement outlives the lock, so it is evaluated independently of
       * `isLoginBlocked`. Without this, a password reset — which clears the block —
       * would also bypass the facial gate.
       */
      if (facialOwed === null && user.requiresFacialVerification && !user.isAdmin && !user.isSuperAdmin) {
        facialOwed = "standing";
      }

      const valid = user.passwordHash ? await bcrypt.compare(password, user.passwordHash) : false;
      if (!valid) {
        /*
         * Administrators are counted like everybody else.
         *
         * This branch used to be `if (user.isAdmin || user.isSuperAdmin) { return
         * 401 }` — no counter, and a response body of `{ message }` alone. Two
         * separate problems:
         *
         *   1. No brute-force protection on the highest-privilege accounts. With
         *      the (now removed) counter reset at the top of the handler, admin
         *      passwords were guessable indefinitely.
         *   2. That bare body was a UNIQUE RESPONSE SHAPE. Every other failed
         *      login returns `{ code, message, attemptsRemaining }`; only an admin
         *      got `{ message }`. One request with a wrong password therefore
         *      revealed whether an address belonged to an administrator — the
         *      single most useful fact an attacker can learn about an address, and
         *      it was free. The endpoint's whole design is that unknown, ordinary
         *      and locked accounts are indistinguishable; this was the hole in it.
         *
         * Admins now take the identical path, and so produce byte-identical
         * response shapes.
         */
        /*
         * Both counters advance on the same failure.
         *
         * `countFailedPasswordAttempt` is the account's own counter and remains
         * authoritative for whether THIS account is blocked. The per-email counter
         * is what produces the number in the response, and it is the only counter
         * that exists for an address with no account — keeping them in step is what
         * makes the two responses indistinguishable.
         */
        const newAttempts = await countFailedPasswordAttempt(user.id);
        /*
         * Still recorded, because the per-email row is what rate-limits attempts against
         * addresses that have no account — but its return value is deliberately NOT what the
         * customer is shown any more.
         *
         * Keeping the two counters "in step" was the previous intent and nothing enforced it.
         * They drifted, and the symptom was a countdown that never moved: "2 attempts
         * remaining", then "2 attempts remaining" again. See attemptStateFromAccountCount for
         * the evidence and the reasoning.
         */
        await recordFailedLogin(normalisedEmail);
        const state = attemptStateFromAccountCount(newAttempts, user.loginBlockedUntil ?? null);

        if (newAttempts >= LOGIN_ATTEMPT_LIMIT) {
          const blockedUntil = new Date(Date.now() + LOGIN_BLOCK_DURATION_MS);

          /*
           * Require a facial check after the lock — but only if this customer can
           * pass one.
           *
           * A gate nobody can open is a permanent lockout, so the requirement is
           * conditional on the service being available AND this account having
           * either a stored baseline or a verified BVN/NIN to route to the identity
           * authority. When it cannot be satisfied, the account keeps the ordinary
           * 24-hour block with password-reset recovery, which is strictly better
           * than being unable to return at all.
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
           * The SAME body the unknown-address branch sends when it hits the same
           * threshold. That is the whole point.
           *
           * This used to add `lockedUntil` and `requiresFacialVerification`, and to
           * vary `recovery` between "facial_verification" and "password_reset". An
           * address with no account behind it cannot produce any of that — it has
           * no lock timestamp and no facial baseline — so five requests against any
           * address classified it with certainty: a real account answered with five
           * or six fields, a non-existent one with four. Every other divergence on
           * this endpoint had already been closed; this was the one left, and it
           * only took five requests to read.
           *
           * `recovery: "password_reset"` is now sent in both cases, and it is
           * accurate for both: a password reset does clear the block. Where a
           * facial check is additionally owed, the customer is told that AFTER they
           * present a correct password — see the `facialOwed` branch below, which
           * is the only place `userId` is disclosed and is now reachable only with
           * the password in hand.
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
        /*
         * The remaining-attempts count IS returned now, and it is safe to.
         *
         * It used to be withheld because it only ever appeared for a real account,
         * which made its presence an account-existence oracle. That is fixed at the
         * source: the unknown-account branch above returns the identical body from
         * the identical counter, so there is nothing here to compare against.
         */
        res.status(401).json({
          code: "INVALID_CREDENTIALS",
          message: failedPasswordMessage(state),
          attemptsRemaining: state.attemptsRemaining,
        });
        return;
      }

      // Successful — reset both failed-attempt counters
      if ((user.passwordAttempts ?? 0) > 0 || user.loginBlockedUntil) {
        await db.update(users).set({ passwordAttempts: 0, loginBlockedUntil: null }).where(eq(users.id, user.id));
      }
      await clearLoginAttempts(normalisedEmail);

      /*
       * NOW answer the facial requirement, with the password already proven.
       *
       * Deferred to here from the pre-password branches above, which is the actual
       * fix: this response carries `userId` and `maskedEmail`, and it used to be
       * reachable by anyone who could guess the email address of an account that
       * had once been locked. No password, no session — just the account's internal
       * id and a partial email, handed to an anonymous caller.
       *
       * The gate itself is unchanged in strength. A correct password still does not
       * sign these customers in; they still have to pass the facial check. What
       * changed is that the existence of the gate, and the identifiers needed to
       * approach it, are no longer disclosed to someone who has not authenticated.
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

      // Block unverified accounts from logging in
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

      // ── CBN: One-Account-One-Device (takeover-after-verification) ─────────────
      // A login from a NEW device (different from the bound one) — or an account
      // flagged PENDING_REACTIVATION — must verify identity with an email code
      // before the new device is bound. On success the OLD device's session is
      // destroyed (kicked out) and a 24-hour ₦20,000 CBN limit is applied.
      const deviceId = (req.body.deviceId as string | undefined) || null;
      const existingDevice = (user as any).boundDeviceId as string | null;
      const accountState = (user as any).accountState as string;
      const isNewDevice = !!(existingDevice && deviceId && existingDevice !== deviceId);

      /*
       * Recognition, evaluated alongside the CBN device binding above.
       *
       * The binding rule asks "is this the one permitted device". This asks "have we
       * seen this device and network before", using a hash the client cannot simply
       * replay — the client's own id combined with headers it does not choose. The two
       * answers differ in a case that matters: a customer whose bound device id is
       * absent from the request (an older client, or one that cleared its storage)
       * passes the binding check silently, and only recognition notices.
       *
       * Both funnel into the same OTP step-up, because building a second verification
       * mechanism for the same question is how two divergent ones end up in a codebase.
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
        /*
         * Hashes stored under the previous formula still identify this device.
         *
         * Without this, dropping Accept-Language and the device class from the hash would
         * invalidate every `known_device_hashes` entry on the platform at once, and the
         * deploy that fixes spurious device challenges would issue one to every customer.
         * The success path re-records under the current hash, so accounts migrate
         * themselves. See legacyDeviceHashes.
         */
        legacyHashes: legacyDeviceHashes({
          deviceId: recognitionId,
          userAgent: req.headers["user-agent"] as string | undefined,
          acceptLanguage: req.headers["accept-language"] as string | undefined,
        }),
        ipPrefix: currentIpPrefix,
        knownDeviceHashes: (user as any).knownDeviceHashes ?? null,
        lastDeviceHash: (user as any).lastDeviceHash ?? null,
        lastLoginIpPrefix: (user as any).lastLoginIpPrefix ?? null,
        // No recorded hash means this account predates recognition, or has never
        // completed a login since it shipped. Treated as the baseline rather than as
        // a new device, so the rollout does not demand an OTP from every customer.
        firstLogin: !(user as any).lastDeviceHash,
      });

      /*
       * Admins are exempt from recognition step-up, matching their existing
       * exemptions from the login lockout. Admin sign-in already carries its own
       * second factor: /api/admin/otp/send + verify, with a signed token. Adding a
       * third prompt would not make the admin path safer.
       */
      const recognitionStepUp =
        recognition.stepUpRequired && !user.isAdmin && !user.isSuperAdmin;

      /*
       * ── The CBN device binding must not re-verify a device it already verified ────
       *
       * `isNewDevice` compares the request's device id against `bound_device_id` — ONE
       * slot, one device. `knownDeviceHashes` is a LIST and already remembers every
       * device the customer has verified. The single slot was overriding the list, and
       * the result was reported as: "it can't logout and come back, it will block me".
       *
       * With one slot, a customer who uses more than one device — the app and a browser,
       * or a phone and a laptop — is re-verified on every switch, and
       * `bindDeviceAndKillOtherSessions` then destroys the session on the other one. So
       * they alternate: verify, get evicted from the other, go back, verify again. There
       * is no state in which both work, and no number of successful verifications ever
       * settles it.
       *
       * No bank behaves that way. They let you trust the app AND internet banking, and
       * ask again only for a device they have genuinely never seen.
       *
       * So a step-up is required only when the bound slot differs AND the device is
       * unrecognised. `recognition.newDevice` is the already-tested answer to the second
       * half, so this reuses it rather than re-deriving "have we seen this hash" — a
       * second implementation of that question is how the two checks came to disagree in
       * the first place.
       *
       * The CBN intent is preserved: a genuinely unknown device still verifies by email
       * before it is bound, and still gets the 24-hour ₦20,000 limit. What changes is
       * that verifying a device is now permanent rather than valid until the customer
       * picks up their other one.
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
       * ── Does the CBN ₦20,000 / 24-hour ceiling actually apply to this verification? ──
       *
       * This distinction existed in the design and was thrown away in the implementation.
       * `deviceFingerprint.ts` opens by stating it plainly: "A customer signing in from a
       * second browser on the same laptop should meet a verification step, not a spending
       * cap. Keeping the two separate is what stops a routine event being punished with a
       * regulatory penalty." But `completeReactivation` set `reactivation_limit_until`
       * unconditionally — it received only `(userId, otp, deviceId)` and had no way to know
       * which of the three checks had fired. So every recognition step-up, on a device the
       * customer had used for months, silently capped their account at ₦20,000 for a day.
       *
       * That is the reported symptom: "sometimes I will use same phone and I will still get
       * this CBN rule". The phone was the same. The hash had drifted (see the
       * Accept-Language note in deviceFingerprint.ts), so recognition fired, and the cap
       * came with it even though `bound_device_id` never changed.
       *
       * The ceiling is a rule about the ONE permitted device changing, so it applies when:
       *
       *   · `bindingStepUp` — the bound device id genuinely differs. A device switch.
       *   · `PENDING_REACTIVATION` — an admin cleared the binding, usually because the
       *     customer reported the handset lost or stolen. Whatever binds next is a new
       *     device by definition, and this is the case where a ceiling is most warranted.
       *
       * It does NOT apply to a bare `recognitionStepUp`, where the bound device is
       * unchanged and PulsePay simply did not recognise the request. Verify who they are —
       * that part was right — but do not fine them for it.
       */
      const cbnCeilingApplies = accountState === "PENDING_REACTIVATION" || bindingStepUp;

      if (accountState === "PENDING_REACTIVATION" || bindingStepUp || recognitionStepUp) {
        await initiateReactivation(
          user.id,
          user.email!,
          user.firstName || "there",
          cbnCeilingApplies,
        );

        /*
         * Record server-side WHO just passed the password check.
         *
         * /api/auth/reactivate used to read the account to reactivate straight
         * out of its own request body. A user id is an identifier, not a secret:
         * this very response hands it to the caller, and it appears elsewhere in
         * the API. So the device-verification step could be completed by anyone
         * who knew a customer's id and the six digits, having never presented the
         * password — two-factor authentication whose first factor was optional.
         *
         * Concretely: someone with read access to a customer's mailbox and
         * nothing else could take the account over the moment a code was sent,
         * bind it to their own device, and evict the real owner (the handler ends
         * every other session by design). The five-attempt cap did not help,
         * because each fresh code resets the counter.
         *
         * The pending subject now lives in the session and only this branch —
         * reached only after a correct password — writes it.
         */
        /*
         * `cbnCeiling` is decided HERE and carried in the session, not re-derived at
         * /api/auth/reactivate.
         *
         * It has to be. By the time the customer submits the six digits, the only inputs
         * that endpoint has are the OTP and a device id — and `bound_device_id` is about to
         * be overwritten with that very device id, so "did the bound device change" is no
         * longer answerable there. The reason has to travel with the challenge.
         *
         * It travels in the session rather than the response body for the same reason
         * `userId` does: a client-supplied value would let the caller decide whether their
         * own account gets capped.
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
          /*
           * Reports which of the three checks actually fired, rather than inferring it
           * from `isNewDevice`.
           *
           * `isNewDevice` is now only half of the binding condition, so using it here
           * would name "new device" as the reason for a step-up that was really caused by
           * PENDING_REACTIVATION or by recognition — and whoever reads this event has no
           * other way to tell those apart. That ambiguity is exactly what made the
           * reported login loop take so long to pin down.
           */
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
          /*
           * So the clients can stop announcing a spending limit that is not coming.
           *
           * Both the web verification screen and the OTP email carried the CBN ₦20,000
           * notice unconditionally, which meant most customers who read it were being told
           * about a penalty that did not apply to them — and the ones it DID apply to had no
           * way to tell the difference. A regulatory notice that appears whether or not the
           * regulation is being applied trains people to ignore it.
           */
          cbnCeiling: cbnCeilingApplies,
          message: bindingStepUp || recognitionStepUp
            ? "New device detected. We've sent a 6-digit code to your email to confirm it's you."
            : "Your account requires identity verification. A code has been sent to your email.",
        }); return; }
      }
      // ────────────────────────────────────────────────────────────────────────

      /*
       * Bootstrap the super-admin from configuration, once.
       *
       * `ADMIN_EMAIL` used to carry a hardcoded default address, so on any
       * deployment that had not set the variable, whoever could receive mail at
       * that address — or register it, had signup not blocked it — was
       * granted isAdmin AND isSuperAdmin automatically on their next login. A
       * hardcoded address in a public repository was a standing grant of the
       * highest privilege in the system.
       *
       * Now it requires an explicit `ADMIN_EMAIL`. No value, no grant. The grant
       * is also audited, because silently acquiring super-admin should never
       * again be something that leaves no trace.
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

      /*
       * New session id on authentication.
       *
       * A session id that existed before the caller proved who they were must not
       * be carried forward as an authenticated one — that is session fixation. The
       * reactivation route already did this; the three paths that actually log
       * people in did not.
       *
       * It matters more since the reactivation flow started writing a pre-auth
       * marker into the session: from that point an unauthenticated caller can
       * legitimately hold a PulsePay session cookie, so "no cookie exists before
       * login" stopped being true. Regenerating is also simply correct — anything
       * that can plant a cookie on a victim's browser, a shared machine included,
       * otherwise ends up holding a valid session for whoever logs in next.
       */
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

      // Persist session synchronously so we have a stable session ID before
      // device binding. This MUST happen before res.json() to prevent a race
      // where a second device logs in before the first device is bound in the DB.
      const saveResult = await saveSession(req);
      if (saveResult !== "ok") {
        // Session was not persisted — returning success here would cause every
        // subsequent API call to get a 401. Fail clearly so the client retries.
        { res.status(503).json({ message: "Login service temporarily unavailable. Please try again in a moment." }); return; }
      }

      await retireForeignBearerFamily(req, user.id, "/api/auth/login");

      // CBN: bind device + kill all other sessions BEFORE responding.
      // Doing this after res.json() (old approach) created a race window where
      // a concurrent login from a second device could succeed before the first
      // device's binding was committed to the database.
      //
      // Also issues this device's HMAC request-signing secret (see
      // requestSigning.ts) — returned in the response below and never stored
      // raw anywhere past this point.
      let signingSecret: string | null = null;
      if (deviceId) {
        try {
          const bound = await bindDeviceAndKillOtherSessions(user.id, deviceId, req.session.id);
          signingSecret = bound.signingSecret;
        } catch (_) {}
      }

      /*
       * Record the device and network this login came from.
       *
       * Written only on a login that actually succeeded, so a failed guess cannot
       * teach the account to recognise the attacker's device. Best-effort: this is
       * observability for the NEXT login, and failing to store it must not fail a
       * sign-in that has already been authorised.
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

      // Track active session (best-effort, non-blocking)
      try {
        const ua = (req.headers["user-agent"] as string | undefined) ?? "Unknown";
        const ip = getClientIp(req);
        await db.insert(activeSessions).values({
          userId: user.id,
          sessionToken: req.session.id,
          deviceInfo: describeSessionDevice(req.headers),
          /*
           * Pinned HERE and nowhere else — session creation, once.
           *
           * Same reasoning `inactivityCheck` applies to `clientKind`: a value re-read
           * from a header on every request is a value its holder can change later, so a
           * live session could relabel itself at will. Stamped by the real client's
           * login and thereafter a property of the session. Nothing updates this column.
           */
          deviceModel: deviceModelFromHeaders(req.headers),
          ipAddress: ip,
        });
      } catch (_) {}

      // Fire login security alert (non-blocking) — standard banking notification
      if (!user.isAdmin && !user.isSuperAdmin) {
        const ip = getClientIp(req) || "Unknown";
        // The phone or browser, in words — not the app's HTTP library ("okhttp/4.12.0").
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
        // SMS login alert
        if (user.phone) {
          sendSms(user.phone, smsLoginAlert(time)).catch(() => {});
        }
      }
      user = await releaseSkippedPhoneStep(user as any);
      const safeUser = toSafeUser(user as any);

      /*
       * For an admin, hand back proof that the PASSWORD factor just succeeded.
       *
       * The admin OTP routes need to know the caller has already authenticated,
       * and cannot rely on the session cookie: the admin portal is served from a
       * different origin and Safari drops it. They previously solved that by
       * accepting a bare `userId` in the request body, which made the password
       * step optional — see admin-token.ts.
       *
       * Short-lived (10 minutes) and purpose-scoped, so it cannot be presented
       * where the 8-hour admin bearer token is expected. Null when SESSION_SECRET
       * is too weak to sign with, in which case only the same-origin session path
       * works, which is the safe degradation.
       */
      const adminChallengeToken =
        user.isAdmin || user.isSuperAdmin ? issueAdminChallengeToken(user.id) : null;

      res.json({
        ...safeUser,
        // The client sets its user from this response, so it needs the same grant-aware label the
        // other two user endpoints return — otherwise the badge is wrong until the next refresh.
        effectiveLimits: effectiveLimitsPayload(user as any),
        ...(adminChallengeToken ? { adminChallengeToken } : {}),
        // Returned exactly once, at the moment the device is bound. The client
        // stores it in the Keychain / Android Keystore and uses it to sign
        // money-moving requests going forward — see requestSigning.ts.
        ...(signingSecret ? { requestSigningSecret: signingSecret } : {}),
      });
    } catch (err: any) {
      console.error("Login error:", err);
      res.status(500).json({ message: "Login failed. Please try again." });
    }
  });

  /*
   * ── Biometric quick sign-in ───────────────────────────────────────────────
   *
   * "Sign in with Face ID / fingerprint". See biometricAuth.ts for why a
   * device-bound token is required and why the device's own biometric result
   * cannot be trusted on its own: it authenticates the holder to the DEVICE, and
   * a boolean from a client is a claim rather than evidence.
   *
   * The token stands in for the PASSWORD factor and nothing else. Enrolling needs
   * a live authenticated session, redemption re-runs every post-password check an
   * ordinary login runs, and money movement is still gated by the transaction PIN
   * on the server for every debit.
   */

  /**
   * POST /api/auth/biometric/enroll  { deviceId }
   *
   * Requires an authenticated session AND recent activity. `requireRecentActivity`
   * matters here: this mints a credential that can later replace the password, so
   * it must not be obtainable from a session someone walked up to and found open.
   * That is the same reasoning the step-up applies to money movement.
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

      /*
       * Refuse on an account that is not in good standing.
       *
       * Enrolling would create a credential that outlives the session, so an
       * account which cannot log in normally must not acquire one that skips the
       * password.
       */
      if (user.isSuspended || user.isLoginBlocked || user.requiresFacialVerification || !user.isVerified) {
        res.status(403).json({
          code: "BIOMETRIC_ENROLMENT_REFUSED",
          message: "Biometric sign-in is not available on this account right now.",
        });
        return;
      }

      /*
       * The device must be the one bound to the account.
       *
       * Without this, a session opened on device A could mint a quick-login
       * credential for device B — handing a second device permanent password-free
       * access in direct contradiction of the one-account-one-device rule.
       */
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
   * Rate-limited by the same `authLimiter` as the password path, because it IS a
   * sign-in path and must not be a way around that ceiling.
   */
  app.post("/api/auth/biometric/login", authLimiter, async (req: any, res) => {
    try {
      const token = typeof req.body?.token === "string" ? req.body.token : "";
      const deviceId = typeof req.body?.deviceId === "string" ? req.body.deviceId.trim() : "";

      /*
       * ONE response for every failure.
       *
       * Distinguishing "unknown token" from "wrong device" from "expired" would
       * tell an attacker which half of a guess was right, and would reveal whether
       * a given device has ever enrolled. The client's only correct reaction to
       * any of them is identical anyway: discard the stored token and ask for the
       * password.
       */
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
       * Every post-password check an ordinary login performs, re-run here.
       *
       * This is what stops the token being a bypass rather than a substitute. A
       * token issued last month must not carry a customer past a suspension, an
       * unverified email or a facial requirement imposed since. On any of these
       * the credential is destroyed as well as refused: the account needs
       * attention through the normal login path, and leaving a live quick-login
       * credential behind would let the customer keep going round this one.
       */
      if (user.isSuspended || user.isLoginBlocked || user.requiresFacialVerification || !user.isVerified) {
        await revokeBiometricToken(user.id);
        res.status(403).json({
          code: "BIOMETRIC_UNAVAILABLE",
          message: "Please sign in with your password to continue.",
        });
        return;
      }

      /*
       * The device must still be the bound one.
       *
       * `redeemBiometricToken` already checked the token's own device binding;
       * this checks the ACCOUNT's, which an admin or a later login could have
       * changed since enrolment.
       */
      if (user.boundDeviceId && user.boundDeviceId !== deviceId) {
        await revokeBiometricToken(user.id);
        res.status(403).json({
          code: "BIOMETRIC_UNAVAILABLE",
          message: "Please sign in with your password to continue.",
        });
        return;
      }

      // Session fixation: a new id on authentication, exactly as the password path.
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

      /*
       * The ROTATED token goes back with the response.
       *
       * Rotation is what makes a captured token unreplayable, so the client has to
       * be handed its replacement or quick sign-in would work exactly once. A
       * client that fails to store it simply falls back to the password, which is
       * the safe direction.
       */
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

  /** POST /api/auth/biometric/revoke — turn quick sign-in off. */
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

  /** GET /api/auth/biometric/status — whether quick sign-in is enrolled. */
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
   * ── Biometric authorisation of the TRANSACTION PIN ────────────────────────
   *
   * Face ID / Touch ID / fingerprint in place of typing the 4-digit transaction
   * PIN for transfers, card funding, revealing card credentials and terminating a
   * card. See biometricPin.ts for the design and for why this is a SEPARATE
   * credential from quick sign-in above rather than a second use of the same one.
   *
   * The one-line version: quick sign-in answers "is this the account holder's
   * enrolled handset", and the transaction PIN answers "does the person holding it
   * right now intend to move this money". One credential answering both would mean
   * a phone unlocked once in the morning could spend all day.
   *
   * These endpoints are the ONLY place the long-lived payment token is ever sent.
   * What travels with an actual debit is a single-use 90-second grant.
   */

  /**
   * POST /api/auth/biometric/pin/enroll  { deviceId, pin }
   *
   * Turn on Face ID for payments. Requires the CURRENT transaction PIN.
   *
   * That requirement is the point: a shortcut to the PIN has to be created by
   * somebody who knows the PIN. Verified through `checkPinForDebit`, which is the
   * same gate a transfer goes through — so the lockout applies, the attempt counter
   * applies, and guessing here is not cheaper than guessing at a transfer. Using
   * the real gate rather than a bare hash comparison is deliberate: a second,
   * gentler PIN-checking path is exactly the kind of thing that becomes the easiest
   * way to brute-force a PIN.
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

      /*
       * Not in good standing → refuse.
       *
       * Same reasoning as quick-sign-in enrolment, and it bites harder here: this
       * credential outlives the session and authorises money leaving the wallet, so
       * an account under suspension or awaiting a facial check must not acquire one.
       */
      if (user.isSuspended || user.isLoginBlocked || user.requiresFacialVerification || !user.isVerified) {
        res.status(403).json({
          code: "BIOMETRIC_ENROLMENT_REFUSED",
          message: "Biometric payment approval is not available on this account right now.",
        });
        return;
      }

      /*
       * The device must be the one bound to the account.
       *
       * Without this a session on device A could mint a payment credential for
       * device B, handing a second handset the ability to spend — in direct
       * contradiction of the one-account-one-device rule.
       */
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
   * Exchange the device-held payment token — released by the OS biometric — for a
   * single-use 90-second grant, and rotate the token.
   *
   * `scope` names what the customer is about to do, and the grant will not
   * authorise anything else. It is validated against a fixed list rather than
   * trusted: an unrecognised scope has to be refused, because a grant with a scope
   * no endpoint requires would be a grant nothing could spend, and a client bug
   * would surface as "Face ID silently stopped working" instead of an error.
   *
   * Rate-limited by `authLimiter`. The token is 256 bits so guessing is not the
   * threat; the limiter is here because this endpoint does a hash lookup and a
   * write per call and should not be a free amplifier.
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

      /*
       * ONE response for every credential failure.
       *
       * "Unknown token" / "wrong device" / "expired" told apart would say which
       * half of a guess was right. The client's reaction to all of them is
       * identical anyway — forget the stored token and ask for the PIN — so there is
       * nothing to gain from distinguishing them. The code says exactly that, so the
       * app knows to fall back rather than to retry.
       */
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
       * The token must belong to the SESSION presenting it.
       *
       * `redeemTxnBiometricToken` finds the account from the token alone, which is
       * what keeps a stolen cookie from being enough. This check is the other
       * direction: a token belonging to another account must not mint a grant in
       * this session, because the grant is spent from the session and would
       * otherwise authorise a debit against the wrong wallet. Treated as
       * compromise — the credential is destroyed, not merely refused.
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

      /*
       * Every account-standing check the enrolment ran, re-run at spend time.
       *
       * A token minted three weeks ago must not carry a customer past a suspension
       * or a facial requirement imposed since. On any of these the credential is
       * destroyed as well as refused: the account needs attention through the normal
       * path, and a live shortcut would let them keep going round it.
       */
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
       * Bind the grant to the amount the customer was shown, when the client sends one.
       *
       * Read from the authorisation request because that is the request the customer
       * actually saw a number on. `card_reveal` and `card_terminate` send none — they
       * move no value — and an older app build sends none either, in which case the
       * grant is amount-free and behaves exactly as it did before. See
       * `TxnBiometricGrantRecord.amount`.
       */
      const requestedAmount = Number((req.body as { amount?: unknown })?.amount);
      const boundAmount = Number.isFinite(requestedAmount) && requestedAmount > 0
        ? requestedAmount
        : null;

      const grant = issueTxnBiometricGrant(req.session, scope, deviceId, new Date(), boundAmount);

      /*
       * Persist the grant BEFORE handing the nonce back.
       *
       * The grant lives on the session, and the session is written to Postgres. Returning
       * the nonce first and letting express-session flush afterwards is a race the client
       * is well placed to win: it receives the nonce and fires the debit immediately, and
       * if that request loads the session before the write lands it finds no grant and
       * refuses the payment — after the customer has already passed Face ID.
       *
       * The WebAuthn options route next door already saves explicitly for the same reason.
       * This one relied on the implicit flush.
       *
       * 503 rather than a nonce we cannot vouch for: a nonce whose grant was never stored
       * is a promise the next request cannot keep, and "try again in a moment" is a far
       * better outcome than a Face ID prompt followed by a refused payment.
       */
      const grantSaved = await saveSession(req);
      if (grantSaved !== "ok") {
        res.status(503).json({
          message: "Please try again in a moment.",
        });
        return;
      }

      /*
       * The idle step-up stamp, exactly as a typed PIN sets it.
       *
       * `requireRecentActivity` refuses a payment on a session idle for more than
       * five minutes. Without this the customer would pass Face ID and then be
       * refused by the idle check with no way to satisfy it — the same unresolvable
       * loop `requirePinForDebit` stamps to avoid. A live biometric is at least as
       * strong evidence of presence as four digits typed on the same screen.
       */
      req.session.stepUpVerifiedAt = Date.now();

      logSecurityEvent("txn_biometric_authorized", {
        userId,
        ipAddress: getClientIp(req),
        endpoint: "/api/auth/biometric/pin/authorize",
        severity: "low",
        details: `Biometric approval granted for ${scope}`,
      }).catch(() => {});

      /*
       * Both the grant and the ROTATED token go back.
       *
       * Rotation is what makes a captured token unreplayable, so the replacement has
       * to reach the client or biometric approval works exactly once. A client that
       * fails to store it falls back to the PIN, which is the safe direction.
       */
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
   * POST /api/auth/biometric/pin/revoke — turn biometric payment approval off.
   *
   * Deliberately NOT gated on the PIN or on recent activity. Turning a shortcut to
   * the money-out gate OFF makes the account strictly safer, and making the safe
   * direction harder than the risky one is how customers end up leaving a
   * credential live because disabling it was inconvenient.
   */
  app.post("/api/auth/biometric/pin/revoke", isLocalAuthenticated, async (req: any, res) => {
    try {
      const userId = req.session?.userId as string | undefined;
      if (!userId) { res.status(401).json({ message: "Not authenticated" }); return; }
      await revokeTxnBiometricToken(userId);
      // Any grant already in flight dies with it, or a payment could still be
      // approved seconds after the customer switched the feature off.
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

  /** GET /api/auth/biometric/pin/status — whether biometric approval is enrolled. */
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
   * ── WebAuthn / Passkey authorisation of the TRANSACTION PIN (web) ─────────
   *
   * See webauthn.ts for the full design. Same relationship a mobile biometric
   * has to the PIN: a passkey assertion here produces a scoped, single-use
   * grant a debit accepts as an alternative to the PIN, verified after the
   * lockout and after the "no PIN configured" refusal — never a bypass.
   */

  /**
   * GET /api/auth/webauthn/register/options — step 1 of registering a passkey.
   *
   * Requires an authenticated session AND recent activity, for the identical
   * reason `POST /api/auth/biometric/pin/enroll` requires the PIN itself:
   * whatever proves knowledge/possession here mints a credential that can
   * later authorise a payment, so it must not be obtainable from a session
   * someone walked up to and found open.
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
        // The challenge has to survive to step 2, and a session is the only
        // per-customer storage this request boundary has.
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
   * POST /api/auth/webauthn/register/verify — step 2, and the ONLY step that
   * requires the current transaction PIN.
   *
   * A shortcut to the PIN has to be created by somebody who demonstrably knows
   * it. Verified through the real `checkPinForDebit` gate — lockout and
   * attempt-counting included — so this is not a second, gentler PIN-checking
   * path than every other money-out action gets.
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
   * GET /api/auth/webauthn/authorize/options?scope=... — begin a step-up.
   *
   * `scope` is validated against the fixed list: an unrecognised scope is
   * refused rather than trusted, because a grant with a scope no endpoint
   * requires would be a grant nothing could spend, and a client bug would
   * surface as "passkey step-up silently stopped working" instead of an error.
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
        // Nothing enrolled — not an error, just nothing to offer. The client's
        // reaction is to show the PIN pad without ever having shown a passkey
        // button in the first place.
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
   * POST /api/auth/webauthn/authorize/verify — verify the assertion and mint
   * the single-use grant.
   *
   * Mirrors `POST /api/auth/biometric/pin/authorize` on mobile: this endpoint
   * exchanges proof of possession for a 90-second grant, and it is the ONLY
   * place that grant is minted. What travels with the actual debit afterwards
   * is the grant nonce (`webauthnAuthorization` in the request body), never
   * anything from this exchange directly.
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

      /*
       * The account-standing checks the mobile biometric endpoint runs on
       * every use — a passkey minted while an account was in good standing
       * must not carry a customer past a suspension or facial requirement
       * imposed since.
       */
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user || user.isSuspended || user.isLoginBlocked || user.requiresFacialVerification || !user.isVerified) {
        refuse();
        return;
      }

      const grant = issueWebauthnGrant(req.session, pending.scope as any);

      // Same idle step-up stamp a typed PIN or a mobile biometric grant sets —
      // a live passkey assertion is at least as strong evidence of presence.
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
   * POST /api/auth/webauthn/revoke — turn passkey step-up off.
   *
   * Deliberately NOT gated on the PIN or on recent activity, for the same
   * reason `POST /api/auth/biometric/pin/revoke` is not: turning a shortcut
   * to the money-out gate OFF makes the account strictly safer.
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

  /** GET /api/auth/webauthn/status — whether passkey step-up is enrolled. */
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

  // Forgot password — generates token and sends email (or returns dev link)
  app.post("/api/auth/forgot-password", authLimiter, async (req: any, res) => {
    try {
      const { email } = req.body;
      if (!email) { res.status(400).json({ message: "Email is required" }); return; }

      const [user] = await db.select().from(users).where(eq(users.email, email.toLowerCase().trim()));

      // Always respond the same way — don't reveal if email exists
      if (!user || !user.passwordHash) {
        { res.json({ message: "If that email exists, a reset link has been sent." }); return; }
      }

      // Invalidate old tokens for this user
      await db.update(passwordResetTokens)
        .set({ used: true })
        .where(and(eq(passwordResetTokens.userId, user.id), eq(passwordResetTokens.used, false)));

      // Generate a secure token. We email the RAW token but store only its SHA-256 hash,
      // so a database leak cannot be turned into a password-reset for any account.
      const rawToken = crypto.randomBytes(40).toString("hex");
      const token = crypto.createHash("sha256").update(rawToken).digest("hex");
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

      await db.insert(passwordResetTokens).values({ userId: user.id, token, expiresAt, used: false });

      // APP_URL must be set in production (e.g. https://pulsepay.com.ng).
      // Falls back to localhost so a local run still produces a usable link.
      const baseUrl = process.env.APP_URL ?? `http://localhost:5000`;
      const resetLink = `${baseUrl}/reset-password?token=${rawToken}`;

      /*
       * Provider-agnostic, and no longer able to hand out the reset link.
       *
       * This previously branched on `process.env.RESEND_API_KEY` and, when it was
       * absent, returned `dev_link` — the working password-reset link — in the HTTP
       * response body to an UNAUTHENTICATED caller. Two things were wrong with it:
       *
       *   1. It was keyed to one vendor. Switching EMAIL_PROVIDER away from Resend
       *      would have unset RESEND_API_KEY and silently turned the production
       *      forgot-password endpoint into an account-takeover oracle: submit any
       *      email address, receive that account's reset link.
       *   2. Even on Resend it was one revoked key away from the same outcome.
       *
       * The convenience is still available locally, where it is genuinely useful,
       * but it is now gated on NOT being production as well as on email being
       * undeliverable — the same both-conditions rule used for test mode.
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
        // Email is down. Say nothing more than usual — the response must not differ
        // from the success case, or it becomes an account-existence oracle.
        //
        // And do NOT log the reset link here. It is a bearer credential that resets the
        // password, and the server log is a far wider trust circle than the customer's
        // inbox — the previous `console.log(resetLink)` ran BEFORE this guard, so on a
        // production deploy with email briefly unconfigured a valid reset token was
        // written to the log stream.
        console.error("[auth] password reset email could not be delivered — no email provider configured.");
        { res.json({ message: "If that email exists, a reset link has been sent." }); return; }
      }
      // Non-production only: surface the link so a developer can use it. Never retained.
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

  // Reset password — validates token and sets new password
  app.post("/api/auth/reset-password", authLimiter, async (req: any, res) => {
    try {
      const { token, newPassword } = req.body;
      if (!token || !newPassword) { res.status(400).json({ message: "Token and new password are required" }); return; }
      // Same policy as signup — a recovery must not be a way to set a WEAKER password than
      // registration allows (signup enforces length + a letter + a number).
      if (newPassword.length < 8) { res.status(400).json({ message: "Password must be at least 8 characters" }); return; }
      if (!/[a-zA-Z]/.test(newPassword)) { res.status(400).json({ message: "Password must contain at least one letter" }); return; }
      if (!/[0-9]/.test(newPassword)) { res.status(400).json({ message: "Password must contain at least one number" }); return; }

      /*
       * `String(token)` rather than the raw value: `createHash().update()` throws a
       * TypeError on a non-string, so `{"token":{}}` produced a 500 from the catch
       * below instead of the same 400 every other malformed token gets. A distinct
       * status code for a distinct input shape is a small oracle, and an avoidable one.
       */
      // Look up by the HASH of the supplied token — raw tokens are never stored
      const tokenHash = crypto.createHash("sha256").update(String(token)).digest("hex");

      /*
       * CLAIM the token, rather than reading it and marking it used afterwards.
       *
       * This was a SELECT with `used = false` in the WHERE, then an UPDATE setting
       * `used = true` some twenty lines later, with a bcrypt hash of the new password
       * in between. Two requests carrying the same valid token could both pass the
       * read before either reached the write, and both would then set a password —
       * last writer winning, with the loser's password silently discarded and both
       * callers told they had succeeded.
       *
       * Making the UPDATE itself the gate collapses the check and the consumption into
       * one statement, so Postgres decides the winner: `used = false` in the WHERE of
       * an UPDATE ... RETURNING means exactly one caller gets a row back. Expiry moves
       * into the same predicate for the same reason.
       *
       * Claiming BEFORE the password is written is the deliberate direction. If the
       * write that follows fails, the token is spent and the customer must request
       * another — mildly annoying, and strictly better than the reverse, where a
       * failure after a successful password change would leave a live token that could
       * set the password again.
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
        /*
         * One message for every failure — fabricated, already used, and expired are
         * indistinguishable. A token that reports "already used" tells an attacker
         * holding a stale link that the address it belongs to is real and that the
         * owner completed a reset.
         */
        { res.status(400).json({ message: "This reset link is invalid or has expired. Please request a new one." }); return; }
      }

      const hashed = await bcrypt.hash(newPassword, 12);
      /*
       * Clearing the login block here is the point of the whole recovery path.
       *
       * This previously set only passwordHash, so a customer locked out by failed
       * attempts could complete the entire reset-by-email flow, be told "Password
       * reset successfully. Please log in with your new password", and then be
       * refused with 403 LOGIN_BLOCKED. Proving control of the registered inbox is
       * strictly stronger evidence than knowing the password, so it must also
       * satisfy the brute-force block.
       */
      await db.update(users).set({
        passwordHash: hashed,
        passwordAttempts: 0,
        isLoginBlocked: false,
        loginBlockedUntil: null,
        updatedAt: new Date(),
      }).where(eq(users.id, record.userId));
      // The token was already marked used by the claiming UPDATE above, which is what
      // makes it single-use under concurrency.

      /*
       * Every session for this user is destroyed below, by `applyTransferHold`
       * (no `currentSid` is passed for this reason — see its docblock: a
       * password reset via emailed link is a recovery flow, not an
       * authenticated action, so nothing is exempted). Previously duplicated
       * here by hand; removed so there is one place this happens.
       */

      // Fire password changed security alert
      let resetEmail: string | null = null;
      try {
        const [resetUser] = await db.select({ email: users.email, firstName: users.firstName }).from(users).where(eq(users.id, record.userId));
        resetEmail = resetUser?.email ?? null;
        if (resetUser?.email) {
          const time = new Date().toLocaleString("en-NG", { timeZone: "Africa/Lagos" });
          sendEmail({ to: resetUser.email, from: emailConfig.securityFrom, subject: "Your PulsePay Password Was Changed", html: passwordChangedEmailHtml(resetUser.firstName || "there", time, "Password Reset Link") }).catch(() => {});
        }
      } catch {}

      /*
       * The per-email failure counter is cleared too.
       *
       * The account's own counter is reset in the UPDATE above. Without clearing
       * this one as well, a customer who reset their password after four wrong
       * attempts would sign in successfully and still be one failure away from a
       * 24-hour lock, because the email counter would still be sitting at four.
       */
      if (resetEmail) await clearLoginAttempts(resetEmail);

      /*
       * A password reset via emailed link takes the cool-off hold AND revokes
       * every session for the account — including, if this request came from an
       * attacker who reached the reset link with a stolen session, that very
       * session.
       *
       * This is the classic takeover route — it needs only the inbox — and unlike
       * the authenticated password change it proves nothing about the person using
       * it beyond access to email. Note the facial requirement is deliberately NOT
       * cleared here: resetting the password must not be a way around the facial
       * gate that a lockout imposed.
       */
      await applyTransferHold(record.userId, TRANSFER_HOLD_REASON.PASSWORD_CHANGED, { ip: getClientIp(req) });

      res.json({ message: "Password reset successfully. Please log in with your new password." });
    } catch (err: any) {
      console.error("Reset password error:", err);
      res.status(500).json({ message: "Something went wrong. Please try again." });
    }
  });

  /**
   * GET /api/auth/facial-verification/status — can this account use a facial check?
   *
   * Unauthenticated by necessity: the caller is someone who cannot sign in. It
   * therefore discloses nothing that identifies an account — no name, no email, no
   * confirmation that the id exists. An unknown id and an id with no baseline return
   * the same body, so this cannot be used to test whether an account exists.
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
      // Named so the client can explain the fallback without guessing at it.
      fallback: eligible ? null : "password_reset",
    });
  });

  /**
   * POST /api/auth/facial-verification — restore access with a face check.
   *
   * The unlock path for an account whose 24-hour lockout has expired. Unauthenticated
   * for the same reason as the status route: the whole point is that the password no
   * longer suffices.
   *
   * Rate-limited on the same limiter as sign-in, and the service keeps its own
   * per-account attempt ceiling on top, so this cannot be used to grind against the
   * biometric engine.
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

      /*
       * A request for an account that does not need a facial check gets the same
       * answer as one for an account that does not exist. Otherwise this endpoint
       * would report which accounts are currently locked out — a live list of
       * accounts worth attacking.
       */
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
       * Clear the gate — and only the gate.
       *
       * A passed facial check restores the ability to sign in with the password. It
       * does NOT create a session: the customer still has to enter their password,
       * which is the point of a second factor. Nor does it lift a cool-off hold on
       * transfers, because proving who you are says nothing about whether the
       * credential change that caused the hold was yours.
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

  // ── CBN: Device Reactivation (enhanced MFA) ──────────────────────────────────
  // Called after REQUIRES_REACTIVATION — verifies OTP, binds new device, sets 24h limit.
  //
  // The account being reactivated is read from the session that the password step
  // wrote, NEVER from the request body. See the REQUIRES_REACTIVATION branch of
  // /api/auth/login for why.
  app.post("/api/auth/reactivate", authLimiter, async (req: any, res) => {
    try {
      const { otp, deviceId } = req.body ?? {};

      const subject = resolveReactivationSubject(req.session);

      // No password step, or it went stale → refuse, and say so in the audit log.
      // A request landing here with a body user id and no session is somebody
      // aiming the flow at an account they do not have the password for.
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

      // Existing clients still send the user id they were given. It is not trusted
      // as identity, but if it disagrees with the session something is wrong and
      // we would rather fail than reactivate the wrong account.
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
         * Two failures, two answers — and this used to be one.
         *
         * Every refusal here said "Verification code is invalid or has expired". That is correct for
         * a wrong or stale OTP and badly wrong for a device we could not recognise, because the code
         * the customer typed may have been perfect. Somebody replacing a lost, sold or broken phone
         * would retype a correct code, be told it was wrong each time, and end up locked out of their
         * own account with nothing to act on. Reactivation is THE legitimate new-phone path, so a
         * misleading refusal here costs access rather than a retry.
         *
         * `unrecognised_device` also means the fault is almost certainly ours — `isPlausibleDeviceId`
         * lists the shapes our clients emit, so a real handset reaching this branch means that list
         * is wrong. The copy therefore points at support instead of asking them to try again, which
         * would not help, and the server log beside it says the same thing in stronger terms.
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

      // New session id for the newly authenticated session. The session that
      // carried the pending marker existed before the second factor was proven,
      // so it must not simply be promoted — that is session fixation, and it
      // matters more here than elsewhere because this route deliberately writes
      // to a session belonging to a caller who is not yet logged in.
      const regenerated = await regenerateSession(req);
      if (regenerated !== "ok") {
        { res.status(503).json({ message: "Verification service temporarily unavailable. Please try again in a moment." }); return; }
      }

      // Create session for the reactivated user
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

      // Session MUST be saved before responding — same pattern as normal login.
      // Sending res.json() outside the callback creates a race window where the
      // dashboard loads and makes API calls before the session exists → 401 crash.
      const saveResult = await saveSession(req);
      if (saveResult !== "ok") {
        { res.status(503).json({ message: "Verification service temporarily unavailable. Please try again in a moment." }); return; }
      }

      await retireForeignBearerFamily(req, user.id, "/api/auth/reactivate");

      // Record active session after save (fire-and-forget, non-blocking)
      try {
        const ua = (req.headers["user-agent"] as string | undefined) ?? "Unknown";
        const ip = getClientIp(req);
        await db.insert(activeSessions).values({
          userId: user.id,
          sessionToken: req.session.id,
          deviceInfo: describeSessionDevice(req.headers),
          /*
           * Pinned HERE and nowhere else — session creation, once.
           *
           * Same reasoning `inactivityCheck` applies to `clientKind`: a value re-read
           * from a header on every request is a value its holder can change later, so a
           * live session could relabel itself at will. Stamped by the real client's
           * login and thereafter a property of the session. Nothing updates this column.
           */
          deviceModel: deviceModelFromHeaders(req.headers),
          ipAddress: ip,
        });
      } catch (_) {}

      /*
       * The OTP the customer just passed IS the step-up, so this device becomes a
       * recognised one.
       *
       * Without this the next sign-in from the same device would demand another
       * code — the recognition check would still see an unknown hash — and a
       * verification step that repeats after being satisfied trains people to
       * expect it and approve it without thinking.
       */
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
        // The new device's HMAC request-signing secret — see requestSigning.ts.
        // Returned exactly once, at the moment this device is bound.
        ...(reactivation.signingSecret ? { requestSigningSecret: reactivation.signingSecret } : {}),
      });
    } catch (err: any) {
      console.error("Reactivation error:", err);
      res.status(500).json({ message: "Verification failed. Please try again." });
    }
  });

  // ── Account deletion ──────────────────────────────────────────────────────────
  // Requires password confirmation. Deletes ALL user data and logs out.
  /*
   * DELETE /api/auth/account — request account closure.
   *
   * This used to hard-delete the customer across a dozen tables. It did not work:
   * the statement `DELETE FROM transactions WHERE wallet_id IN (...)` referenced a
   * column that does not exist (transactions has from_wallet_id / to_wallet_id),
   * so every attempt raised Postgres 42703. Because the deletes were not wrapped
   * in a transaction, the statements before the failing one had already committed
   * — so pressing "close my account" destroyed the customer's virtual cards and
   * card history, returned "Could not delete account", and left the account
   * standing.
   *
   * Even working it would have been wrong: it deleted `transactions`, which are
   * records a payment provider must retain, and which are shared with the
   * counterparty of every transfer.
   *
   * It now starts the lifecycle in accountLifecycle.ts. See that file for why
   * restriction-then-retention is used instead of erasure, and why no retention
   * period is hardcoded.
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

      // Refuse while the account still holds money or has a payment in flight.
      // Closing over a balance strands the customer's own funds behind an account
      // they can no longer sign into.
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
       * Tell the customer, at the address on file, before anything irreversible
       * happens. Account closure is a common goal of someone who has taken over a
       * session, so the owner needs a chance to notice and cancel.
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

  // Local logout
  app.post("/api/auth/logout", async (req: any, res) => {
    const sessionToken = req.session?.id;
    // Remove active session record — best-effort
    if (sessionToken) {
      try { await db.delete(activeSessions).where(eq(activeSessions.sessionToken, sessionToken)); } catch (_) {}
    }
    /*
     * Revoke any refresh-token family this session speaks for.
     *
     * Without this, signing out on the phone would be cosmetic. Destroying the session
     * below ends the CURRENT credential, but the refresh token lives in the Keychain
     * independently of it — so the app's very next request would mint a fresh access
     * token, rebuild a session and carry on, and the customer who chose "sign out"
     * would still be signed in. The credential that outlives the session has to be
     * revoked by the same action that ends it.
     *
     * Best-effort, and deliberately before `destroy`, so the session id is still
     * available to identify the family. A failure here must not stop the logout: the
     * local session still ends, which is the part the customer can see.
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
       * Clear both cookies, and the legacy name.
       *
       * A customer logout must also end any admin capability in that browser: the
       * two are separate credentials now, and leaving the admin cookie behind after
       * "sign out" would be exactly the kind of surprise this separation exists to
       * remove. The legacy name is cleared too so a browser holding a pre-rename
       * cookie is not left with a stale one it keeps sending.
       */
      res.clearCookie(USER_SESSION_COOKIE);
      res.clearCookie(LEGACY_SESSION_COOKIE);
      clearAdminSessionCookie(res);
      res.json({ success: true });
    });
  });

  // Verify password — lightweight re-authentication for app unlock (NOT for transactions)
  // Does NOT create a new session; confirms the user's identity for the current session.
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
       * This endpoint unlocks the app lock, so it is a password oracle against an
       * already-stolen session and must be counted like a login.
       *
       * It previously did none of that: unlimited wrong passwords were accepted
       * (subject only to authLimiter's per-IP budget, which an attacker with the
       * session cookie can simply wait out), nothing was written to
       * password_attempts, and no security event was recorded — so an attacker
       * grinding the password behind the lock screen produced no trace anywhere.
       * Sharing the login counter means the lock screen cannot be used to sidestep
       * the brute-force protection on /api/auth/login.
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
        /*
         * Administrators are counted too.
         *
         * This used to read `if (!isAdminUser) { ...count the failure... }`, so
         * the accounts with the most authority in the system were the only ones
         * exempt from brute-force protection: an attacker could guess an admin's
         * password indefinitely, at whatever rate the IP limiter allowed, and
         * never trip a single lockout. The exemption presumably existed to stop
         * an admin locking themselves out of their own console. It made the
         * super-admin the softest target on the platform.
         */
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

  // Get current local user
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
      /*
       * `effectiveLimits` belongs on THIS endpoint too.
       *
       * The mobile app hydrates its `user` from here (on launch and on every refresh), not from
       * `/api/auth/user`. Without this block `effectiveLimits` was always undefined on mobile, so
       * every screen fell back to its hardcoded tier table and a customer holding the Ultimate grant
       * read "Tier 3 · Premium" — while the limit-upgrade screen, which asks a different endpoint,
       * correctly told them their account was Ultimate.
       */
      res.json({ ...safeUser, effectiveLimits: effectiveLimitsPayload(user as any) });
    } catch (err) {
      res.status(500).json({ message: "Internal server error" });
    }
  });
}

/**
 * Middleware: works for BOTH the configured OIDC provider and local session.
 *
 * Bearer tokens need no branch here. `bearerSessionShim` (bearerSession.ts) has
 * already turned a verified token into a real express-session before this runs, so a
 * mobile request arrives with `req.session.userId` set exactly as a browser's does.
 * That is deliberate and is the whole point of the design: there is one authenticated
 * path, so there is no second path that could drift from it. See bearerSession.ts for
 * what happens to the step-up gate when a bearer path skips the session.
 */
export const isLocalAuthenticated = async (req: any, res: any, next: any) => {
  if (req.session?.pendingRetirementSessionId) {
    return res.status(401).json({ code: "SESSION_SWITCH_PENDING", message: "Please sign in again." });
  }
  // Local session auth
  if (req.session?.userId) {
    const [user] = await db.select().from(users).where(eq(users.id, req.session.userId));
    if (user) {
      req.localUser = user;
      return next();
    }
  }
  return respondUnauthorized(req, res);
};

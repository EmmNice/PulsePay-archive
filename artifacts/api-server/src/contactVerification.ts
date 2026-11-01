import bcrypt from "bcryptjs";
import crypto from "crypto";
import { and, desc, eq, isNull, lt, sql } from "drizzle-orm";
import { contactVerifications, users } from "@workspace/db";
import { db } from "./db.js";
import { sendEmail, codeEmailHtml, otpEmailHtml } from "./email.js";
import { emailConfig } from "./email/config.js";
import { sendSms, smsDeliverable, smsOtp } from "./sms.js";
import { recordProviderFailure } from "./providerDiag.js";
import { logSecurityEvent } from "./securityTelemetry.js";
import { isTestModeAllowed } from "./env.js";

export type Channel = "EMAIL" | "PHONE" | "PIN_RESET" | "PIN_RESET_SMS" | "PIN_CHANGE" | "PIN_CHANGE_SMS" | "SECURITY_RECOVERY";

const EMAIL_CHANNELS: readonly Channel[] = ["EMAIL", "PIN_RESET", "PIN_CHANGE", "SECURITY_RECOVERY"];

type EmailCodeChannel = "EMAIL" | "PIN_RESET" | "PIN_CHANGE" | "SECURITY_RECOVERY";

const EMAIL_SUBJECTS: Record<EmailCodeChannel, string> = {
  EMAIL: "Your PulsePay verification code",
  PIN_RESET: "Reset your PulsePay transaction PIN",
  PIN_CHANGE: "Change your PulsePay transaction PIN",
  SECURITY_RECOVERY: "Recover your PulsePay account",
};

export const CODE_TTL_MS = 10 * 60 * 1000;

export const MAX_ATTEMPTS = 5;

/**
 * Phone verification is required only when a code can actually reach the customer: an SMS
 * provider is configured, or the sandbox code is active outside production.
 *
 * With neither (no Termii yet, and production refuses the sandbox code) every sign-up stopped at
 * the phone step with a code that was never sent. The step is skipped until SMS is set up, and
 * comes back by itself the moment it is, with no code change.
 */
export function phoneVerificationEnforced(): boolean {
  return smsDeliverable() || sandboxPhoneCode() !== null;
}

export function sandboxPhoneCode(): string | null {
  if (smsDeliverable() || !isTestModeAllowed(process.env)) return null;

  const configured = (process.env.SANDBOX_PHONE_OTP ?? "").trim();
  if (configured && /^\d{6}$/.test(configured)) return configured;
  if (configured) {
    console.error(
      `[ContactVerification] SANDBOX_PHONE_OTP must be exactly 6 digits; got ${configured.length}.`,
    );
  }
  return null;
}

function generateCode(): string {
  return String(crypto.randomInt(100000, 1000000));
}

export function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  if (digits.length < 7) return "your phone";
  return `${digits.slice(0, 3)}•••${digits.slice(-4)}`;
}

export function maskEmail(email: string): string {
  return email.replace(/^(.{2}).*(@.+)$/, "$1•••$2");
}

export interface IssueResult {
  sent: boolean;
  destination: string;
  masked: string;
  undeliverable: boolean;
  sandboxCode?: string | null;
  expiresAt: Date;
}

export async function issueCode(opts: {
  userId: string;
  channel: Channel;
  destination: string;
  firstName?: string | null;
}): Promise<IssueResult> {
  const { userId, channel, destination } = opts;
  const code = generateCode();
  const codeHash = await bcrypt.hash(code, 10);
  const expiresAt = new Date(Date.now() + CODE_TTL_MS);

  await db.delete(contactVerifications).where(
    and(eq(contactVerifications.userId, userId), eq(contactVerifications.channel, channel)),
  );
  await db.insert(contactVerifications).values({ userId, channel, destination, codeHash, expiresAt });

  if (EMAIL_CHANNELS.includes(channel)) {
    const result = await sendEmail({
      to: destination,
      from: emailConfig.securityFrom,
      subject: EMAIL_SUBJECTS[channel as EmailCodeChannel],
      html: channel === "EMAIL"
        ? otpEmailHtml(opts.firstName?.trim() || "there", code)
        : codeEmailHtml(channel as "PIN_RESET" | "PIN_CHANGE" | "SECURITY_RECOVERY", opts.firstName?.trim() || "there", code),
    });
    if (!result.ok) {
      recordProviderFailure("email", "sendVerificationCode", {
        message: result.error ?? result.skipped ?? "email provider reported failure",
        code: result.skipped,
      });
      console.error(
        `[ContactVerification] verification email to ${maskEmail(destination)} FAILED: ${result.error ?? result.skipped}`,
      );
    }
    return {
      sent: result.ok,
      destination,
      masked: maskEmail(destination),
      undeliverable: !result.ok,
      expiresAt,
    };
  }

  const masked = maskPhone(destination);
  const sandbox = sandboxPhoneCode();

  if (!smsDeliverable()) {
    if (sandbox) {
      console.warn(
        `[ContactVerification] SMS not configured — ${masked} must use the sandbox code (SANDBOX_PHONE_OTP).`,
      );
      return { sent: false, destination, masked, undeliverable: false, expiresAt, sandboxCode: sandbox };
    }

    recordProviderFailure("sms", "sendVerificationCode", {
      message:
        "No SMS provider configured and SANDBOX_PHONE_OTP is unset, so the mandatory phone " +
        "verification step cannot be completed. Configure SMS_PROVIDER and its credentials for " +
        "real delivery (see /api/diag/readiness, which names the variable the ACTIVE provider " +
        "needs), or set SANDBOX_PHONE_OTP for sandbox testing.",
    });
    console.error(
      `[ContactVerification] SMS is not configured and no sandbox code is set — ${masked} CANNOT verify.`,
    );
    return { sent: false, destination, masked, undeliverable: true, expiresAt };
  }

  const smsResult = await sendSms(destination, smsOtp(code, "10 mins"));
  if (!smsResult.ok) {
    recordProviderFailure("sms", "sendVerificationCode", {
      message: smsResult.error ?? smsResult.skipped ?? "SMS provider reported failure",
      code: smsResult.skipped,
    });
    console.error(`[ContactVerification] verification SMS to ${masked} FAILED: ${smsResult.error ?? smsResult.skipped}`);
  }
  return {
    sent: smsResult.ok,
    destination,
    masked,
    undeliverable: !smsResult.ok,
    expiresAt,
  };
}

export type VerifyOutcome =
  | { ok: true }
  | { ok: false; code: "NO_CODE"; message: string }
  | { ok: false; code: "EXPIRED"; message: string }
  | { ok: false; code: "TOO_MANY_ATTEMPTS"; message: string }
  | { ok: false; code: "INCORRECT"; message: string; attemptsLeft: number };

export async function verifyCode(opts: {
  userId: string;
  channel: Channel;
  code: string;
}): Promise<VerifyOutcome> {
  const [record] = await db
    .select()
    .from(contactVerifications)
    .where(
      and(
        eq(contactVerifications.userId, opts.userId),
        eq(contactVerifications.channel, opts.channel),
        isNull(contactVerifications.consumedAt),
      ),
    )
    .orderBy(desc(contactVerifications.createdAt))
    .limit(1);

  if (!record) {
    return { ok: false, code: "NO_CODE", message: "No verification code is pending. Request a new one." };
  }
  if (new Date() > record.expiresAt) {
    return { ok: false, code: "EXPIRED", message: "That code has expired. Request a new one." };
  }
  const tooMany: VerifyOutcome = {
    ok: false,
    code: "TOO_MANY_ATTEMPTS",
    message: "Too many incorrect attempts. Request a new code.",
  };
  if (record.attempts >= MAX_ATTEMPTS) return tooMany;

  const submitted = String(opts.code).trim();

  const sandboxCode = opts.channel === "PHONE" ? sandboxPhoneCode() : null;
  if (sandboxCode && submitted === sandboxCode) {
    if (!(await consume(record.id))) {
      return { ok: false, code: "NO_CODE", message: "No verification code is pending. Request a new one." };
    }
    logSecurityEvent("phone_verified_via_sandbox_code", {
      userId: opts.userId,
      severity: "high",
      details:
        "Phone verified with the configured SANDBOX_PHONE_OTP because no SMS provider is set. " +
        "Configuring any SMS provider disables this automatically.",
    }).catch(() => {});
    return { ok: true };
  }

  // Take the attempt before comparing. Checking first and counting after let parallel guesses
  // all pass the check, so far more than MAX_ATTEMPTS could be tried against one code.
  const [claimed] = await db
    .update(contactVerifications)
    .set({ attempts: sql`${contactVerifications.attempts} + 1` })
    .where(
      and(
        eq(contactVerifications.id, record.id),
        isNull(contactVerifications.consumedAt),
        lt(contactVerifications.attempts, MAX_ATTEMPTS),
      ),
    )
    .returning({ attempts: contactVerifications.attempts });
  if (!claimed) return tooMany;

  const matches = await bcrypt.compare(submitted, record.codeHash);
  if (!matches) {
    const attemptsLeft = Math.max(0, MAX_ATTEMPTS - claimed.attempts);
    return {
      ok: false,
      code: "INCORRECT",
      message: attemptsLeft > 0 ? "Incorrect code." : "Too many incorrect attempts. Request a new code.",
      attemptsLeft,
    };
  }

  if (!(await consume(record.id))) {
    return { ok: false, code: "NO_CODE", message: "No verification code is pending. Request a new one." };
  }
  return { ok: true };
}

/** Mark a code used. False if another request already used it. */
async function consume(id: number): Promise<boolean> {
  const rows = await db
    .update(contactVerifications)
    .set({ consumedAt: new Date() })
    .where(and(eq(contactVerifications.id, id), isNull(contactVerifications.consumedAt)))
    .returning({ id: contactVerifications.id });
  return rows.length > 0;
}

export async function hasLiveCode(userId: string, channel: Channel): Promise<boolean> {
  const [record] = await db
    .select({ expiresAt: contactVerifications.expiresAt, attempts: contactVerifications.attempts })
    .from(contactVerifications)
    .where(
      and(
        eq(contactVerifications.userId, userId),
        eq(contactVerifications.channel, channel),
        isNull(contactVerifications.consumedAt),
      ),
    )
    .orderBy(desc(contactVerifications.createdAt))
    .limit(1);
  return !!record && new Date() <= record.expiresAt && record.attempts < MAX_ATTEMPTS;
}

export async function advanceIfContactsVerified(userId: string): Promise<string> {
  const [u] = await db
    .select({
      isVerified: users.isVerified,
      phoneVerified: users.phoneVerified,
      onboardingStep: users.onboardingStep,
    })
    .from(users)
    .where(eq(users.id, userId));
  if (!u) return "ACCOUNT";

  if (u.onboardingStep !== "VERIFY") return u.onboardingStep;

  const emailOk = u.isVerified;
  const phoneOk = u.phoneVerified || !phoneVerificationEnforced();
  if (!emailOk || !phoneOk) return "VERIFY";

  await db.update(users).set({ onboardingStep: "PROFILE", updatedAt: new Date() }).where(eq(users.id, userId));
  return "PROFILE";
}

/**
 * Move a customer on from the phone step when phone verification is not being enforced: they
 * verified their email and were left waiting for an SMS that could not be sent. Returns the user
 * with the step they are now on. Does nothing while verification is enforced.
 */
export async function releaseSkippedPhoneStep<T extends { id: string; onboardingStep?: string | null; isVerified?: boolean | null }>(
  user: T,
): Promise<T> {
  if (phoneVerificationEnforced() || user.onboardingStep !== "VERIFY" || !user.isVerified) return user;
  const next = await advanceIfContactsVerified(user.id);
  return { ...user, onboardingStep: next };
}

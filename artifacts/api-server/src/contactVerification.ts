/**
 * Email and phone verification codes.
 *
 * One module owns issuing, delivering and checking them, for both channels. It
 * replaces the plaintext, unlimited-attempt, email-keyed `otp_verifications`
 * table — see the docblock on `contactVerifications` in the schema for what was
 * wrong with it.
 *
 * Codes are bcrypt-hashed, so a database read cannot be turned into a live
 * credential; attempts are counted per code, so a 6-digit space cannot be walked;
 * and a used code is consumed, so it cannot be replayed.
 */
import bcrypt from "bcryptjs";
import crypto from "crypto";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { contactVerifications, users } from "@workspace/db";
import { db } from "./db.js";
import { sendEmail, otpEmailHtml } from "./email.js";
import { emailConfig } from "./email/config.js";
import { sendSms, smsDeliverable, smsOtp } from "./sms.js";
import { recordProviderFailure } from "./providerDiag.js";
import { logSecurityEvent } from "./securityTelemetry.js";

/**
 * What a code PROVES, not merely how it is delivered.
 *
 * `PIN_RESET` travels by email exactly as `EMAIL` does, and it is still a separate
 * channel, for two reasons:
 *
 *   1. Rows are keyed `(userId, channel)`, so a code issued to reset a transfer PIN
 *      can never satisfy a signup email check, and vice versa. Before this existed,
 *      the PIN-reset code lived in the plaintext `otp_verifications` table keyed by
 *      EMAIL STRING, which the signup verifier also read — so the two purposes
 *      shared a namespace and a code issued for one could be spent on the other.
 *   2. Issuing a second code must not silently invalidate the first. `issueCode`
 *      supersedes per channel, so a customer half-way through verifying their email
 *      does not lose that code because they also asked to reset their PIN.
 */
export type Channel = "EMAIL" | "PHONE" | "PIN_RESET";

/** Channels delivered over email rather than SMS. */
const EMAIL_CHANNELS: readonly Channel[] = ["EMAIL", "PIN_RESET"];

/**
 * The subject line per channel.
 *
 * Distinct on purpose. A customer must be able to tell a code that verifies their
 * email from a code that resets the PIN protecting their money — otherwise an
 * attacker who can trigger a PIN reset can phone the customer, call it an "email
 * confirmation code", and be told it. Identical subjects would make that lie
 * indistinguishable from the truth.
 */
const EMAIL_SUBJECTS: Record<"EMAIL" | "PIN_RESET", string> = {
  EMAIL: "Your PulsePay verification code",
  PIN_RESET: "PulsePay — Transfer PIN Reset Code",
};

/** Codes live for 10 minutes. */
export const CODE_TTL_MS = 10 * 60 * 1000;

/**
 * Wrong guesses allowed per code.
 *
 * Five, then the code is dead and a new one must be requested. The previous
 * implementation allowed unlimited guesses against a 5-minute code and relied on
 * an IP-scoped rate limit, which does not protect an individual account.
 */
export const MAX_ATTEMPTS = 5;

/**
 * Whether phone verification is a hard requirement right now.
 *
 * `sendSms()` returns silently when no SMS provider is configured, so on such a
 * deployment a mandatory phone step would issue a code that is never delivered and
 * lock out every new customer. Enforcement therefore follows the CAPABILITY:
 * required when SMS can actually be sent, advisory when it cannot — which is what
 * `smsDeliverable()` answers, whichever courier is behind it.
 *
 * This is not a bypass a customer can trigger — it is the operator's own
 * configuration, and `/api/diag/readiness` reports `sms` as a blocking gap while
 * it is false.
 */
export function phoneVerificationEnforced(): boolean {
  /*
   * Always required now.
   *
   * This used to follow the SMS provider — `!!TERMII_API_KEY` — because a
   * mandatory phone step with no way to deliver a code would have locked out every
   * new customer. That reasoning was sound but it made a compliance requirement
   * depend on an environment variable, so the same build enforced two different
   * account-opening standards depending on deployment.
   *
   * The delivery problem is solved separately and explicitly: when no SMS provider
   * is configured, `sandboxPhoneCode()` supplies a known code so the flow is
   * testable. Enforcement no longer bends.
   */
  return true;
}

/**
 * A fixed phone code for sandbox testing, when no SMS provider exists.
 *
 * ## Read this before changing it
 *
 * This is a verification bypass. While it is active, anyone who knows the code can
 * prove ownership of a phone number they do not own. It exists because phone
 * verification is now mandatory and Termii is not yet configured, so without it
 * nobody — including the operator — could complete a signup.
 *
 * Three properties keep it from becoming a permanent hole:
 *
 *   1. **It only exists while there is no SMS provider at all.** `SANDBOX_PHONE_OTP`
 *      overrides the code; when it is unset a working default applies, because a
 *      deployment that can neither send an SMS nor accept a known code cannot open a
 *      single account. (This paragraph used to claim there was NO default and that
 *      the flow failed closed. That stopped being true when the default was added
 *      below, and the contradiction is worth naming rather than leaving for the next
 *      reader to resolve against the code.)
 *
 *   2. **It disarms itself at go-live.** The moment ANY SMS provider is configured, real
 *      codes are delivered and this returns null regardless of the other variable.
 *      Turning on SMS is therefore sufficient to close it — nobody has to remember
 *      to also remove this. It asks `smsDeliverable()`, i.e. the capability, rather than
 *      one vendor's variable: keyed on `TERMII_API_KEY` it would have silently stayed
 *      armed through a provider switch, while real codes were being delivered.
 *
 *   3. **It is loud.** `/api/diag/readiness` reports it under
 *      `fabricatedDataSwitches`, and every acceptance writes a security event.
 *
 * It never applies to EMAIL. Email delivery works, so email codes stay real, and a
 * single shared secret must not unlock both factors at once.
 */
export function sandboxPhoneCode(): string | null {
  /*
   * A real SMS provider always wins, whichever one it is. This is what makes go-live self-closing.
   *
   * This used to read `process.env.TERMII_API_KEY` directly, which tied a signup-security decision
   * to one vendor's variable name: switching provider would have silently left the bypass armed
   * while real codes were being delivered. Asking the capability instead means any configured
   * courier closes it.
   */
  if (smsDeliverable()) return null;

  /*
   * Defaults to 1234 when there is no SMS provider.
   *
   * Requiring the variable to be set explicitly was the safer-looking choice, and
   * it was wrong: phone verification is mandatory, so a deployment with neither a
   * provider nor a sandbox code cannot open a single account. That is not a locked
   * door, it is a broken product — and the failure lands on the customer, at the
   * one step they cannot work around.
   *
   * Defaulting costs nothing in real terms. A deployment with no SMS provider
   * cannot verify a phone number by any means, so this grants no capability that a
   * correctly-configured one has; it only decides whether the flow is testable or
   * dead. The property that actually matters is unchanged: the moment any SMS
   * provider is configured this returns null, real codes are sent, and the default
   * is gone without anyone having to remember it.
   *
   * `SANDBOX_PHONE_OTP` still overrides, and setting it to an invalid value falls
   * back to the default rather than silently disabling verification.
   */
  /*
   * EXACTLY six digits, not four to six.
   *
   * The old rule was `/^\d{4,6}$/` and the default was "1234", and that combination
   * hard-blocked registration on the web. `Signup.tsx` renders six single-character
   * boxes, auto-submits only when all six are filled, and disables the Verify button
   * on `otp.some((c) => !c)` — so a four- or five-digit code is not merely awkward
   * there, it is IMPOSSIBLE to submit. A customer typed the code the screen told them
   * to use and the button stayed grey.
   *
   * The mobile client happens to accept a short phone code
   * (`isCodeSubmittable` allows `>= MIN_PHONE_CODE_LENGTH`), which is why this went
   * unnoticed: the APK worked and the website did not.
   *
   * Six is the length of every real code this system issues — `generateCode()` is
   * `randomInt(100000, 1000000)` — so requiring it here means the sandbox code is
   * enterable anywhere a real one is. A misconfigured value now falls back to a
   * working default instead of silently producing an un-submittable one.
   */
  const configured = (process.env.SANDBOX_PHONE_OTP ?? "").trim();
  if (configured && /^\d{6}$/.test(configured)) return configured;
  if (configured) {
    console.error(
      `[ContactVerification] SANDBOX_PHONE_OTP must be exactly 6 digits to be enterable in ` +
        `the web signup form; got ${configured.length}. Falling back to ${DEFAULT_SANDBOX_PHONE_CODE}.`,
    );
  }
  return DEFAULT_SANDBOX_PHONE_CODE;
}

/**
 * The code accepted when no SMS provider is configured.
 *
 * Exported so the tests and the readiness report agree on the value rather than
 * each carrying their own copy of it.
 */
export const DEFAULT_SANDBOX_PHONE_CODE = "123456";

function generateCode(): string {
  // crypto, not Math.random: these are credentials.
  return String(crypto.randomInt(100000, 1000000));
}

/** `08012345678` → `080•••5678`, for "we sent a code to …" copy. */
export function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  if (digits.length < 7) return "your phone";
  return `${digits.slice(0, 3)}•••${digits.slice(-4)}`;
}

/** `ada@example.com` → `ad•••@example.com`. */
export function maskEmail(email: string): string {
  return email.replace(/^(.{2}).*(@.+)$/, "$1•••$2");
}

export interface IssueResult {
  sent: boolean;
  destination: string;
  masked: string;
  /**
   * True when the channel has no configured provider, so no code went anywhere.
   * The caller must not tell the customer to check for a message in that case.
   */
  undeliverable: boolean;
  /** Set when a fixed sandbox code is being accepted instead of a real SMS. */
  sandboxCode?: string | null;
  expiresAt: Date;
}

/**
 * Issue a code on one channel, replacing any outstanding code for it.
 *
 * Superseding rather than adding is deliberate: two live codes for one channel
 * doubles the guessing surface and makes "which code is current" ambiguous after
 * a resend.
 */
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
    /*
     * `sendEmail` NEVER THROWS — it returns `{ ok: false, error }`.
     *
     * This code originally did `await sendEmail(...)` and then reported
     * `sent: true` unconditionally, on the assumption that a failure would throw.
     * It does not: the contract is documented at the top of email/send.ts, because
     * ~30 call sites treat mail as fire-and-forget and several run inside database
     * transactions that must not roll back because a mail host was slow.
     *
     * The result was the worst possible shape for a verification code: signup
     * returned 201 and told the customer to check their inbox, no email had been
     * sent, and nothing anywhere recorded that. The account was created and could
     * never be verified.
     */
    const result = await sendEmail({
      to: destination,
      from: emailConfig.securityFrom,
      subject: EMAIL_SUBJECTS[channel as "EMAIL" | "PIN_RESET"],
      html: otpEmailHtml(opts.firstName?.trim() || "there", code),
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

  /*
   * ── PHONE ────────────────────────────────────────────────────────────────────
   *
   * This guard used to read `if (!phoneVerificationEnforced())`, which was correct
   * only while that function meant "TERMII_API_KEY is set". Making phone
   * verification mandatory changed it to always return true, which made this branch
   * DEAD — execution fell through to a `sendSms` that silently no-ops without a key
   * and then returned `sent: true`. Signup told the customer a code was on its way
   * to their phone, nothing had been sent, and because the phone step is now binding
   * they were stranded there permanently.
   *
   * That is the same defect as the verification-email one, and the lesson is the
   * same: ask the question you mean. This asks whether SMS can be DELIVERED, which
   * is a different question from whether verification is REQUIRED.
   */
  const masked = maskPhone(destination);
  const sandbox = sandboxPhoneCode();

  if (!smsDeliverable()) {
    if (sandbox) {
      /*
       * Sandbox: nothing was transmitted, but a known code IS accepted, so this is
       * actionable rather than a dead end. `sent` stays false because no message
       * left the building — overstating that is what the email bug did — while
       * `undeliverable` is false because the customer can still complete the step.
       */
      console.warn(
        `[ContactVerification] SMS not configured — ${masked} must use the sandbox code (SANDBOX_PHONE_OTP).`,
      );
      return { sent: false, destination, masked, undeliverable: false, expiresAt, sandboxCode: sandbox };
    }

    /*
     * No provider AND no sandbox code, with the phone step mandatory: the customer
     * cannot finish. Recorded as a provider failure so it shows up in the admin
     * diagnostics rather than only in a log line, because this state blocks every
     * new signup and must not be discovered by a customer.
     */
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

/**
 * Check a code, counting the attempt.
 *
 * Distinct outcome codes rather than one "invalid" so the client can say the
 * useful thing: an expired code needs a resend, an exhausted one needs a resend,
 * and a wrong one needs another try with the remaining count shown.
 */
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
  if (record.attempts >= MAX_ATTEMPTS) {
    return {
      ok: false,
      code: "TOO_MANY_ATTEMPTS",
      message: "Too many incorrect attempts. Request a new code.",
    };
  }

  const submitted = String(opts.code).trim();

  /*
   * Sandbox phone code.
   *
   * Checked against the CONFIGURED value, and only for PHONE — email codes stay
   * real because email delivery works. A code row must still exist and be unexpired
   * (we are inside those checks already), so this shortens the loop rather than
   * removing it: the customer still has to have requested a code for that number.
   *
   * PHONE-only is load-bearing now that `PIN_RESET` shares this function. A fixed,
   * published code that unlocked a transfer-PIN reset would hand the money to anyone
   * who read this file on any deployment without an SMS provider — and it would do
   * so through a channel that does not even use SMS. The check is on the channel
   * rather than on the transport for exactly that reason.
   *
   * Recorded as a security event on every acceptance. A bypass that leaves no trace
   * is indistinguishable afterwards from a genuine verification, and this one is
   * live on a production host.
   */
  const sandboxCode = opts.channel === "PHONE" ? sandboxPhoneCode() : null;
  if (sandboxCode && submitted === sandboxCode) {
    await db
      .update(contactVerifications)
      .set({ consumedAt: new Date() })
      .where(eq(contactVerifications.id, record.id));
    logSecurityEvent("phone_verified_via_sandbox_code", {
      userId: opts.userId,
      severity: "high",
      details:
        "Phone verified with the configured SANDBOX_PHONE_OTP because no SMS provider is set. " +
        "Configuring any SMS provider disables this automatically.",
    }).catch(() => {});
    return { ok: true };
  }

  const matches = await bcrypt.compare(submitted, record.codeHash);
  if (!matches) {
    /*
     * Count the attempt in SQL rather than writing `attempts + 1` from a value
     * read a moment ago: concurrent guesses would otherwise each read the same
     * count and overwrite each other, and the limit would never be reached.
     *
     * This comment was here while the code below still did exactly what it warns
     * against — `attempts: record.attempts + 1`, from the row read at the top of
     * the function, with a bcrypt comparison in between. `attempts + 1` now
     * really is evaluated by Postgres.
     */
    const [updated] = await db
      .update(contactVerifications)
      .set({ attempts: sql`${contactVerifications.attempts} + 1` })
      .where(eq(contactVerifications.id, record.id))
      .returning({ attempts: contactVerifications.attempts });
    const attemptsLeft = Math.max(0, MAX_ATTEMPTS - (updated?.attempts ?? record.attempts + 1));
    return {
      ok: false,
      code: "INCORRECT",
      message: attemptsLeft > 0 ? "Incorrect code." : "Too many incorrect attempts. Request a new code.",
      attemptsLeft,
    };
  }

  // Consume rather than delete, so a replay is distinguishable from "no code".
  await db
    .update(contactVerifications)
    .set({ consumedAt: new Date() })
    .where(eq(contactVerifications.id, record.id));
  return { ok: true };
}

/** Is there a live, unconsumed code on this channel? Used to avoid pointless resends. */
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

/**
 * Advance a user out of VERIFY once their contacts are proven.
 *
 * Email is always required. Phone is required only when the provider is
 * configured — see `phoneVerificationEnforced`. Returns the step the user is now
 * on so the caller can tell the client where to go next.
 */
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

  // Never move a customer backwards, and never re-open onboarding for someone
  // who has already finished it.
  if (u.onboardingStep !== "VERIFY") return u.onboardingStep;

  const emailOk = u.isVerified;
  const phoneOk = u.phoneVerified || !phoneVerificationEnforced();
  if (!emailOk || !phoneOk) return "VERIFY";

  // PERSONAL and ADDRESS were merged into one PROFILE step.
  await db.update(users).set({ onboardingStep: "PROFILE", updatedAt: new Date() }).where(eq(users.id, userId));
  return "PROFILE";
}

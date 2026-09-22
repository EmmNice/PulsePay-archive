/**
 * CBN One-Account-One-Device Enforcement Module
 *
 * Implements the Central Bank of Nigeria anti-fraud device-binding framework:
 *  - One active device per account at all times
 *  - PENDING_REACTIVATION state when admin clears a device binding
 *  - Enhanced MFA (email OTP) on first login from a new device
 *  - 24-hour ₦20,000 transaction limit after device switch (CBN mandate)
 */

import bcrypt from "bcryptjs";
import crypto from "crypto";
import { db } from "./db";
import { users, activeSessions } from "@workspace/db";
import { sessions } from "@workspace/db";
import { eq, sql } from "drizzle-orm";
import { EMAIL_BRAND } from "./email";
import { sendEmail } from "./email";
import {
  codePanel,
  headline,
  lede,
  notice,
  section,
  securityNotice,
  shell,
} from "./email/components.js";
import { logSecurityEvent, getClientIp } from "./securityTelemetry";

// Re-exported from ./limits rather than redeclared: this file used to carry its
// own copy of the 20_000 figure, a fifth independent definition of the same rule.
export { CBN_REACTIVATION_DAILY_LIMIT } from "./limits";
/*
 * Also re-exported rather than declared, for the same reason as the limit beside it: both
 * clients state "for 24 hours" in their own reactivation copy, so the figure had three
 * definitions across the workspace. One now, in `lib/nigeria/src/regulation.ts`.
 */
export { CBN_REACTIVATION_HOURS } from "@workspace/nigeria";
// Imported as well as re-exported: line ~216 uses it to compute the window expiry, and a
// bare `export ... from` creates no local binding.
import { CBN_REACTIVATION_HOURS } from "@workspace/nigeria";
const OTP_EXPIRY_MINUTES = 5;
const MAX_OTP_ATTEMPTS = 5; // burn the OTP after this many wrong guesses (brute-force protection)

// ── Email template ─────────────────────────────────────────────────────────────

/**
 * @param cbnCeiling Whether the ₦20,000 / 24-hour ceiling will actually be applied on
 *   success. When false the notice is omitted rather than softened: telling somebody
 *   their account is about to be limited when it is not is the same error as not telling
 *   them when it is, and this email is the only place most customers ever read the rule.
 */
export function deviceVerificationEmailHtml(
  firstName: string,
  otp: string,
  cbnCeiling: boolean,
): string {
  /*
   * ── REBUILT ON THE SHARED EMAIL DESIGN SYSTEM ─────────────────────────────────
   *
   * This template hand-rolled its own shell and broke four rules the rest of the layer keeps —
   * which matters more here than anywhere, because this is the single most phishing-sensitive
   * message PulsePay sends. "Somebody signed in from a new device, here is a code" is the exact
   * shape of the attack, so it is the email a customer most needs to recognise as genuine.
   *
   *   1. A GRADIENT masthead — `linear-gradient(135deg, coral, ink)`. Outlook renders HTML through
   *      Word, which does not support gradients at all, so the slab resolved to nothing and the
   *      white wordmark on it disappeared. The one email whose branding must be unmistakable was
   *      unbranded in Outlook.
   *   2. A LINK INTO THE PRODUCT — `<a href="https://pulsepay.com.ng/support">Contact support
   *      immediately</a>`. `emailLinkPolicy.test.ts` forbids these and could not see this one: it
   *      only ever read `email.ts`. Now a `mailto:`, which opens a mail client rather than teaching
   *      a customer to click links in security mail.
   *   3. An EMOJI (`&#9888;&#65039;`) in the CBN notice, which renders as tofu in several clients.
   *   4. `max-width:520px`, `font-family:monospace` and its own paddings — a third width and a
   *      Courier code block in a system that had standardised on neither.
   *
   * The copy is unchanged apart from the support sentence. What the customer is told, and the CBN
   * ceiling logic below, are deliberately untouched.
   */
  const cbnNotice = cbnCeiling
    ? notice(
        "caution",
        `Because this is a change of the device registered to your account, a <strong>&#8358;20,000 daily transaction limit</strong> ` +
          `will apply for the next 24 hours, as required by CBN anti-fraud regulations.`,
        { title: "CBN regulatory notice", html: true },
      )
    : "";

  return shell(
    section(
      headline("Verify your new device") +
        lede(
          `Hi ${firstName}, your account was flagged for enhanced verification after a device switch. ` +
            `Enter the code below to confirm it is you.`,
        ) +
        codePanel(`Expires in ${OTP_EXPIRY_MINUTES} minutes`, otp) +
        cbnNotice +
        securityNotice(
          `If you did not try to sign in, your account may be at risk. Email ` +
            `<a href="mailto:support@pulsepay.com.ng" style="color:${EMAIL_BRAND.coralInk};font-weight:600;">support@pulsepay.com.ng</a> ` +
            `straight away. PulsePay will never ask you for this code.`,
          // Carries a `mailto:` anchor, so the notice must not escape it — the default does.
          { html: true },
        ),
    ),
    { preheader: `Your device verification code expires in ${OTP_EXPIRY_MINUTES} minutes` },
  );
}

// ── Core functions ──────────────────────────────────────────────────────────────

/**
 * Generates a 6-digit OTP, hashes and saves it to the user row, sends via email.
 */
export async function initiateReactivation(
  userId: string,
  email: string,
  firstName: string,
  cbnCeiling: boolean,
): Promise<void> {
  const otp = crypto.randomInt(100_000, 999_999).toString();
  const hashed = await bcrypt.hash(otp, 10);
  const expiresAt = new Date(Date.now() + OTP_EXPIRY_MINUTES * 60 * 1000);

  await db.execute(sql`
    UPDATE users
    SET reactivation_otp = ${hashed},
        reactivation_otp_expires_at = ${expiresAt.toISOString()},
        reactivation_otp_attempts = 0
    WHERE id = ${userId}
  `);

  sendEmail({
    to: email,
    subject: "PulsePay — Device Verification Code",
    html: deviceVerificationEmailHtml(firstName, otp, cbnCeiling),
  }).catch(() => {});
}

export type ReactivationResult = { success: false } | { success: true; signingSecret: string | null };

/**
 * Verifies the OTP and, if valid, completes device rebinding + applies CBN 24h limit.
 * Returns the outcome, including a fresh request-signing secret for the newly
 * bound device on success — see requestSigning.ts. This is a device (re)bind
 * exactly like an ordinary login's, so it gets the same secret issuance.
 */
export async function completeReactivation(
  userId: string,
  otp: string,
  deviceId: string,
  /**
   * Whether this verification is a genuine change of the registered device, and so
   * carries the CBN 24-hour ₦20,000 ceiling.
   *
   * Required, with no default. A default of `true` is what the previous signature
   * effectively had, and it is the reason every recognition step-up quietly capped an
   * account that had not switched devices at all. A default of `false` would be worse: it
   * would drop a regulatory control silently if a new caller forgot the argument. Making
   * it explicit forces whoever adds the next call site to decide, which is the only safe
   * option for a flag that either fines a customer or waives a CBN rule.
   *
   * Decided at the login that issued the challenge and carried in the session — see the
   * `cbnCeilingApplies` block in localAuth.ts. It cannot be re-derived here, because this
   * function is about to overwrite the very column the decision depends on.
   */
  cbnCeiling: boolean,
): Promise<ReactivationResult> {
  // Whole verify-and-rebind runs in ONE transaction with the user row locked
  // (FOR UPDATE), so concurrent OTP submissions cannot race the attempt counter.
  return await db.transaction(async (tx) => {
    const result = await tx.execute(sql`
      SELECT reactivation_otp, reactivation_otp_expires_at, reactivation_otp_attempts
      FROM users WHERE id = ${userId} FOR UPDATE
    `);
    const row = result.rows[0] as any;
    if (!row?.reactivation_otp || !row?.reactivation_otp_expires_at) return { success: false as const };

    // Expired → clear and reject
    if (new Date(row.reactivation_otp_expires_at) < new Date()) {
      await tx.execute(sql`
        UPDATE users SET reactivation_otp = NULL, reactivation_otp_expires_at = NULL, reactivation_otp_attempts = 0
        WHERE id = ${userId}
      `);
      return { success: false as const };
    }

    // Too many wrong guesses → burn the OTP so a fresh login is required to re-issue one.
    // Stops a password-holder from brute-forcing the 6-digit code within the 10-min window.
    const attempts = Number(row.reactivation_otp_attempts ?? 0);
    if (attempts >= MAX_OTP_ATTEMPTS) {
      await tx.execute(sql`
        UPDATE users SET reactivation_otp = NULL, reactivation_otp_expires_at = NULL, reactivation_otp_attempts = 0
        WHERE id = ${userId}
      `);
      return { success: false as const };
    }

    const valid = await bcrypt.compare(otp, row.reactivation_otp);
    if (!valid) {
      await tx.execute(sql`
        UPDATE users SET reactivation_otp_attempts = ${attempts + 1} WHERE id = ${userId}
      `);
      return { success: false as const };
    }

    /*
     * The ceiling is applied only for a real device change.
     *
     * `null` rather than "leave the column alone": a customer part-way through an existing
     * ceiling who then verifies an unrecognised device has not switched devices, and
     * carrying the old expiry forward would extend a penalty this verification did not
     * earn. Clearing it is also what `evaluateSpend` reads as "no ceiling" — it tests
     * `reactivationLimitUntil > now`, so a past timestamp and a null behave alike, and null
     * is the honest representation of "no ceiling in force".
     */
    const limitUntil = cbnCeiling
      ? new Date(Date.now() + CBN_REACTIVATION_HOURS * 60 * 60 * 1000).toISOString()
      : null;

    await tx.execute(sql`
      UPDATE users
      SET bound_device_id = ${deviceId},
          account_state = 'ACTIVE',
          reactivation_limit_until = ${limitUntil},
          reactivation_otp = NULL,
          reactivation_otp_expires_at = NULL,
          reactivation_otp_attempts = 0
      WHERE id = ${userId}
    `);

    // Kick out the OLD device — destroy all existing sessions for this user.
    // The caller creates the new session AFTER this returns, so this is safe.
    await tx.execute(sql`DELETE FROM sessions WHERE sess->>'userId' = ${userId}`);
    await tx.execute(sql`DELETE FROM active_sessions WHERE user_id = ${userId}`);

    return { success: true as const, signingSecret: null };
  }).then(async (result): Promise<ReactivationResult> => {
    if (!result.success) return result;
    /*
     * Issue the new device's signing secret OUTSIDE the transaction above.
     *
     * `issueSigningSecret` does its own UPDATE against `users` and is
     * best-effort by design (see its call site in `bindDeviceAndKillOtherSessions`)
     * — a failure here must not undo a reactivation that has already committed
     * and already evicted the old device's sessions. Doing it inside the FOR
     * UPDATE transaction above would hold that row lock for an extra
     * encryption call and a second round trip for no benefit: the reactivation
     * itself does not depend on whether the secret is issued.
     */
    try {
      const { issueSigningSecret } = await import("./requestSigning.js");
      const issued = await issueSigningSecret(userId, deviceId);
      return { success: true, signingSecret: issued.secret };
    } catch (err) {
      console.error(`[DeviceAuth] Failed to issue signing secret for ${userId} after reactivation:`, err);
      return { success: true, signingSecret: null };
    }
  });
}

/**
 * After a successful login session is created:
 * - Binds the device ID to the user
 * - Kills all other active sessions for this user
 * - Issues a fresh HMAC request-signing secret for THIS device
 *
 * Returns the raw signing secret so the caller can include it in the login
 * response — it is generated here, at the one moment a device is (re)bound,
 * and returned exactly once. See requestSigning.ts for what it is for.
 *
 * Bundled into this same function rather than called separately at each of the
 * (now three) login call sites for the reason `applyTransferHold` bundles the
 * biometric-token revocations: this is already the one place device binding
 * happens, so it is where everything that has to happen AT THE SAME MOMENT as
 * device binding belongs. A signing secret issued anywhere else could drift out
 * of sync with which device is actually bound.
 */
export async function bindDeviceAndKillOtherSessions(
  userId: string,
  deviceId: string,
  currentSid: string,
): Promise<{ signingSecret: string | null }> {
  await db.execute(sql`UPDATE users SET bound_device_id = ${deviceId} WHERE id = ${userId}`);

  try {
    await db.execute(sql`DELETE FROM sessions WHERE sess->>'userId' = ${userId} AND sid != ${currentSid}`);
    await db.execute(sql`DELETE FROM active_sessions WHERE user_id = ${userId} AND session_token != ${currentSid}`);
  } catch (_) {}

  try {
    const { issueSigningSecret } = await import("./requestSigning.js");
    const issued = await issueSigningSecret(userId, deviceId);
    return { signingSecret: issued.secret };
  } catch (err) {
    /*
     * Best-effort, deliberately: request signing is a defence-in-depth layer
     * (see requestSigning.ts's fail-open middleware), not something money
     * movement depends on. A failure to issue a secret here must not fail the
     * login that has already succeeded and already bound the device.
     */
    console.error(`[DeviceAuth] Failed to issue signing secret for ${userId}:`, err);
    return { signingSecret: null };
  }
}

/**
 * Admin override: clears device binding and sets PENDING_REACTIVATION.
 * The user must complete enhanced MFA on their next login.
 */
export async function adminClearDeviceBinding(targetUserId: string, adminId: string, req: any): Promise<void> {
  await db.execute(sql`
    UPDATE users
    SET bound_device_id = NULL,
        account_state = 'PENDING_REACTIVATION',
        reactivation_otp = NULL,
        reactivation_otp_expires_at = NULL
    WHERE id = ${targetUserId}
  `);

  // Force-logout all sessions for this user
  try {
    await db.execute(sql`DELETE FROM sessions WHERE sess->>'userId' = ${targetUserId}`);
    await db.execute(sql`DELETE FROM active_sessions WHERE user_id = ${targetUserId}`);
  } catch (_) {}

  /*
   * And the signing secret dies with the binding.
   *
   * The secret is only ever meaningful in the context of a specific bound
   * device; clearing the binding without also clearing the secret would leave
   * a request-signing credential valid for a device the account no longer
   * claims to be bound to, satisfying `verifySignedRequest`'s device-match
   * check against a binding that has already been revoked everywhere else.
   */
  try {
    const { revokeSigningSecret } = await import("./requestSigning.js");
    await revokeSigningSecret(targetUserId);
  } catch (_) {}

  logSecurityEvent("session_revoked", {
    userId: adminId,
    ipAddress: getClientIp(req),
    endpoint: req.path,
    details: `Admin cleared device binding for user ${targetUserId} — account set to PENDING_REACTIVATION`,
  }).catch(() => {});
}

/**
 * Mask an email for display (e.g. j***@gmail.com)
 */
export function maskEmail(email: string): string {
  const [local, domain] = email.split("@");
  if (!domain) return email;
  return `${local[0]}***@${domain}`;
}

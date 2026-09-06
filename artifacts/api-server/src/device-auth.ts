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
import { logSecurityEvent, getClientIp } from "./securityTelemetry";

// Re-exported from ./limits rather than redeclared: this file used to carry its
// own copy of the 20_000 figure, a fifth independent definition of the same rule.
export { CBN_REACTIVATION_DAILY_LIMIT } from "./limits";
export const CBN_REACTIVATION_HOURS = 24;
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
  const cbnNotice = cbnCeiling
    ? `
        <div style="background:#FEF3C7;border:1px solid #FDE68A;border-radius:10px;padding:14px 16px;margin:0 0 24px">
          <p style="color:#92400E;font-size:13px;margin:0;font-weight:600">&#9888;&#65039; CBN Regulatory Notice</p>
          <p style="color:#92400E;font-size:12px;margin:6px 0 0;line-height:1.5">
            Because this is a change of the device registered to your account, a <strong>&#8358;20,000 daily transaction limit</strong>
            will apply for the next 24 hours as required by CBN anti-fraud regulations.
          </p>
        </div>`
    : "";

  return `
    <div style="font-family:'Inter','Segoe UI',Arial,sans-serif;max-width:520px;margin:0 auto;background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 2px 16px rgba(0,0,0,0.08)">
      <div style="background:${EMAIL_BRAND.coral};background-image:linear-gradient(135deg,${EMAIL_BRAND.coral} 0%,${EMAIL_BRAND.ink} 140%);padding:32px 32px 24px">
        <div style="font-size:28px;font-weight:800;color:#fff;letter-spacing:-0.5px">PulsePay</div>
        <p style="color:rgba(255,255,255,0.85);margin:8px 0 0;font-size:14px">New Device Verification</p>
      </div>
      <div style="padding:32px">
        <p style="color:#111827;font-size:16px;margin:0 0 8px">Hi ${firstName},</p>
        <p style="color:#374151;font-size:14px;line-height:1.6;margin:0 0 24px">
          Your PulsePay account was flagged for <strong>enhanced verification</strong> after a device switch was detected.
          To protect your funds, please enter the code below to verify your identity and log in on your new device.
        </p>
        <div style="background:${EMAIL_BRAND.surface};border:1px solid ${EMAIL_BRAND.line};border-radius:12px;padding:20px;text-align:center;margin:0 0 24px">
          <p style="color:#6B7280;font-size:12px;font-weight:600;letter-spacing:0.05em;text-transform:uppercase;margin:0 0 8px">Your Verification Code</p>
          <p style="color:${EMAIL_BRAND.coralInk};font-size:40px;font-weight:800;letter-spacing:0.15em;margin:0;font-family:monospace">${otp}</p>
          <p style="color:#9CA3AF;font-size:12px;margin:8px 0 0">Expires in ${OTP_EXPIRY_MINUTES} minutes</p>
        </div>
        ${cbnNotice}
        <p style="color:#6B7280;font-size:12px;line-height:1.5;margin:0">
          If you did not attempt to log in, your account may be compromised.
          <a href="https://pulsepay.com.ng/support" style="color:${EMAIL_BRAND.coralInk}">Contact support immediately</a>.
        </p>
      </div>
    </div>
  `;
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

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
import { users, activeSessions } from "@shared/schema";
import { sessions } from "@shared/models/auth";
import { eq, sql } from "drizzle-orm";
import { sendEmail } from "./email";
import { logSecurityEvent, getClientIp } from "./securityTelemetry";

export const CBN_REACTIVATION_DAILY_LIMIT = 20_000;
export const CBN_REACTIVATION_HOURS = 24;
const OTP_EXPIRY_MINUTES = 5;
const MAX_OTP_ATTEMPTS = 5; // burn the OTP after this many wrong guesses (brute-force protection)

// ── Email template ─────────────────────────────────────────────────────────────

export function deviceVerificationEmailHtml(firstName: string, otp: string): string {
  return `
    <div style="font-family:sans-serif;max-width:520px;margin:0 auto;background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 2px 16px rgba(0,0,0,0.08)">
      <div style="background:linear-gradient(135deg,#4F46E5,#7C3AED);padding:32px 32px 24px">
        <div style="font-size:28px;font-weight:800;color:#fff;letter-spacing:-0.5px">⚡ PulsePay</div>
        <p style="color:#c7d2fe;margin:8px 0 0;font-size:14px">New Device Verification</p>
      </div>
      <div style="padding:32px">
        <p style="color:#111827;font-size:16px;margin:0 0 8px">Hi ${firstName},</p>
        <p style="color:#374151;font-size:14px;line-height:1.6;margin:0 0 24px">
          Your PulsePay account was flagged for <strong>enhanced verification</strong> after a device switch was detected.
          To protect your funds, please enter the code below to verify your identity and log in on your new device.
        </p>
        <div style="background:#F5F3FF;border:1px solid #DDD6FE;border-radius:12px;padding:20px;text-align:center;margin:0 0 24px">
          <p style="color:#6B7280;font-size:12px;font-weight:600;letter-spacing:0.05em;text-transform:uppercase;margin:0 0 8px">Your Verification Code</p>
          <p style="color:#4F46E5;font-size:40px;font-weight:800;letter-spacing:0.15em;margin:0;font-family:monospace">${otp}</p>
          <p style="color:#9CA3AF;font-size:12px;margin:8px 0 0">Expires in ${OTP_EXPIRY_MINUTES} minutes</p>
        </div>
        <div style="background:#FEF3C7;border:1px solid #FDE68A;border-radius:10px;padding:14px 16px;margin:0 0 24px">
          <p style="color:#92400E;font-size:13px;margin:0;font-weight:600">⚠️ CBN Regulatory Notice</p>
          <p style="color:#92400E;font-size:12px;margin:6px 0 0;line-height:1.5">
            For your security, a <strong>₦20,000 daily transaction limit</strong> will be applied to your account
            for the next 24 hours as required by CBN anti-fraud regulations.
          </p>
        </div>
        <p style="color:#6B7280;font-size:12px;line-height:1.5;margin:0">
          If you did not attempt to log in, your account may be compromised.
          <a href="https://pulsepay.com.ng/support" style="color:#4F46E5">Contact support immediately</a>.
        </p>
      </div>
    </div>
  `;
}

// ── Core functions ──────────────────────────────────────────────────────────────

/**
 * Generates a 6-digit OTP, hashes and saves it to the user row, sends via email.
 */
export async function initiateReactivation(userId: string, email: string, firstName: string): Promise<void> {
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
    html: deviceVerificationEmailHtml(firstName, otp),
  }).catch((err) => { console.warn("[Email] Failed to send device verification code:", err?.message); });
}

/**
 * Verifies the OTP and, if valid, completes device rebinding + applies CBN 24h limit.
 * Returns true on success, false on invalid/expired OTP.
 */
export async function completeReactivation(userId: string, otp: string, deviceId: string): Promise<boolean> {
  // Whole verify-and-rebind runs in ONE transaction with the user row locked
  // (FOR UPDATE), so concurrent OTP submissions cannot race the attempt counter.
  return await db.transaction(async (tx) => {
    const result = await tx.execute(sql`
      SELECT reactivation_otp, reactivation_otp_expires_at, reactivation_otp_attempts
      FROM users WHERE id = ${userId} FOR UPDATE
    `);
    const row = result.rows[0] as any;
    if (!row?.reactivation_otp || !row?.reactivation_otp_expires_at) return false;

    // Expired → clear and reject
    if (new Date(row.reactivation_otp_expires_at) < new Date()) {
      await tx.execute(sql`
        UPDATE users SET reactivation_otp = NULL, reactivation_otp_expires_at = NULL, reactivation_otp_attempts = 0
        WHERE id = ${userId}
      `);
      return false;
    }

    // Too many wrong guesses → burn the OTP so a fresh login is required to re-issue one.
    // Stops a password-holder from brute-forcing the 6-digit code within the 10-min window.
    const attempts = Number(row.reactivation_otp_attempts ?? 0);
    if (attempts >= MAX_OTP_ATTEMPTS) {
      await tx.execute(sql`
        UPDATE users SET reactivation_otp = NULL, reactivation_otp_expires_at = NULL, reactivation_otp_attempts = 0
        WHERE id = ${userId}
      `);
      return false;
    }

    const valid = await bcrypt.compare(otp, row.reactivation_otp);
    if (!valid) {
      await tx.execute(sql`
        UPDATE users SET reactivation_otp_attempts = ${attempts + 1} WHERE id = ${userId}
      `);
      return false;
    }

    const limitUntil = new Date(Date.now() + CBN_REACTIVATION_HOURS * 60 * 60 * 1000);

    await tx.execute(sql`
      UPDATE users
      SET bound_device_id = ${deviceId},
          account_state = 'ACTIVE',
          reactivation_limit_until = ${limitUntil.toISOString()},
          reactivation_otp = NULL,
          reactivation_otp_expires_at = NULL,
          reactivation_otp_attempts = 0
      WHERE id = ${userId}
    `);

    // Kick out the OLD device — destroy all existing sessions for this user.
    // The caller creates the new session AFTER this returns, so this is safe.
    await tx.execute(sql`DELETE FROM sessions WHERE sess->>'userId' = ${userId}`);
    await tx.execute(sql`DELETE FROM active_sessions WHERE user_id = ${userId}`);

    return true;
  });
}

/**
 * After a successful login session is created:
 * - Binds the device ID to the user
 * - Kills all other active sessions for this user
 */
export async function bindDeviceAndKillOtherSessions(userId: string, deviceId: string, currentSid: string): Promise<void> {
  await db.execute(sql`UPDATE users SET bound_device_id = ${deviceId} WHERE id = ${userId}`);

  try {
    await db.execute(sql`DELETE FROM sessions WHERE sess->>'userId' = ${userId} AND sid != ${currentSid}`);
    await db.execute(sql`DELETE FROM active_sessions WHERE user_id = ${userId} AND session_token != ${currentSid}`);
  } catch (err) {
    console.error(`[DeviceAuth] Failed to kill other sessions for user ${userId}:`, (err as Error)?.message);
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
  } catch (err) {
    console.error(`[DeviceAuth] Failed to force-logout sessions for user ${targetUserId}:`, (err as Error)?.message);
  }

  logSecurityEvent("session_revoked", {
    userId: adminId,
    ipAddress: getClientIp(req),
    endpoint: req.path,
    details: `Admin cleared device binding for user ${targetUserId} — account set to PENDING_REACTIVATION`,
  }).catch((err) => { console.warn("[Security] Failed to log session_revoked event:", err?.message); });
}

/**
 * Mask an email for display (e.g. j***@gmail.com)
 */
export function maskEmail(email: string): string {
  const [local, domain] = email.split("@");
  if (!domain) return email;
  return `${local[0]}***@${domain}`;
}

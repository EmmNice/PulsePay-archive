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

export { CBN_REACTIVATION_DAILY_LIMIT } from "./limits";
export { CBN_REACTIVATION_HOURS } from "@workspace/nigeria";
import { CBN_REACTIVATION_HOURS } from "@workspace/nigeria";

async function revokeCredentialsOfReplacedDevice(userId: string, reason: string): Promise<void> {
  try {
    const { revokeAllFamiliesForUser } = await import("./refreshTokenStore.js");
    const families = await revokeAllFamiliesForUser(userId, reason);
    if (families > 0) {
      console.log(
        `[DeviceAuth] revoked ${families} refresh token famil${families === 1 ? "y" : "ies"} for ` +
          `user ${userId} (${reason}) — the replaced device can no longer mint access tokens.`,
      );
    }
  } catch (err) {
    console.error(`[DeviceAuth] could not revoke refresh families for ${userId}:`, err);
  }

  try {
    const { revokeBiometricToken } = await import("./biometricAuth.js");
    await revokeBiometricToken(userId);
  } catch (err) {
    console.error(`[DeviceAuth] could not revoke biometric sign-in for ${userId}:`, err);
  }

  try {
    const { revokeTxnBiometricToken } = await import("./biometricPin.js");
    await revokeTxnBiometricToken(userId);
  } catch (err) {
    console.error(`[DeviceAuth] could not revoke biometric payment approval for ${userId}:`, err);
  }
}

export function isPlausibleDeviceId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const id = value.trim();
  if (/^[0-9a-f]{64}$/i.test(id)) return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return true;
  if (/^[0-9a-z]{8,64}$/i.test(id)) return true;
  return false;
}
const OTP_EXPIRY_MINUTES = 5;
const MAX_OTP_ATTEMPTS = 5;

export function deviceVerificationEmailHtml(
  firstName: string,
  otp: string,
  cbnCeiling: boolean,
): string {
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
          { html: true },
        ),
    ),
    { preheader: `Your device verification code expires in ${OTP_EXPIRY_MINUTES} minutes` },
  );
}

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

export type ReactivationResult =
  | { success: false; reason?: "invalid_otp" | "unrecognised_device" }
  | { success: true; signingSecret: string | null };

export async function completeReactivation(
  userId: string,
  otp: string,
  deviceId: string,
  cbnCeiling: boolean,
): Promise<ReactivationResult> {
  if (!isPlausibleDeviceId(deviceId)) {
    console.error(
      `[DeviceAuth] refused a reactivation carrying an implausible device id for user ${userId}. ` +
        `The OTP was not consumed and no binding, ceiling or session was changed. If this is a real ` +
        `customer on a real handset, the shape list in isPlausibleDeviceId is wrong and THAT is the ` +
        `bug — they cannot bind their new phone until it is corrected.`,
    );
    logSecurityEvent("suspicious_device_binding", {
      userId,
      details:
        `Refused a reactivation with an implausible device id (length ${String(deviceId ?? "").length}) — ` +
        `OTP untouched, binding and sessions left intact`,
      severity: "medium",
    }).catch(() => {});
    return { success: false as const, reason: "unrecognised_device" as const };
  }

  return await db.transaction(async (tx) => {
    const result = await tx.execute(sql`
      SELECT reactivation_otp, reactivation_otp_expires_at, reactivation_otp_attempts
      FROM users WHERE id = ${userId} FOR UPDATE
    `);
    const row = result.rows[0] as any;
    if (!row?.reactivation_otp || !row?.reactivation_otp_expires_at) return { success: false as const };

    if (new Date(row.reactivation_otp_expires_at) < new Date()) {
      await tx.execute(sql`
        UPDATE users SET reactivation_otp = NULL, reactivation_otp_expires_at = NULL, reactivation_otp_attempts = 0
        WHERE id = ${userId}
      `);
      return { success: false as const };
    }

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

    const limitUntil = cbnCeiling
      ? new Date(Date.now() + CBN_REACTIVATION_HOURS * 60 * 60 * 1000).toISOString()
      : null;

    await tx.execute(sql`
      UPDATE users
      SET bound_device_id = ${deviceId},
          account_state = 'ACTIVE',
          -- Never shortens or clears a cap already running (e.g. 24 hours after a phone change).
          reactivation_limit_until = CASE WHEN ${limitUntil}::timestamp IS NULL THEN reactivation_limit_until
                                          ELSE GREATEST(COALESCE(reactivation_limit_until, ${limitUntil}::timestamp), ${limitUntil}::timestamp) END,
          restricted_limit_reason = CASE WHEN ${limitUntil}::timestamp IS NULL THEN restricted_limit_reason ELSE 'NEW_DEVICE' END,
          reactivation_otp = NULL,
          reactivation_otp_expires_at = NULL,
          reactivation_otp_attempts = 0
      WHERE id = ${userId}
    `);

    await tx.execute(sql`DELETE FROM sessions WHERE sess->>'userId' = ${userId}`);
    await tx.execute(sql`DELETE FROM active_sessions WHERE user_id = ${userId}`);

    return { success: true as const, signingSecret: null };
  }).then(async (result): Promise<ReactivationResult> => {
    if (!result.success) return result;
    await revokeCredentialsOfReplacedDevice(userId, "device_reactivated");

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

export async function bindDeviceAndKillOtherSessions(
  userId: string,
  deviceId: string,
  currentSid: string,
): Promise<{ signingSecret: string | null }> {
  if (!isPlausibleDeviceId(deviceId)) {
    console.error(
      `[DeviceAuth] refused to bind an implausible device id for user ${userId}. Nothing was ` +
        `changed: the existing binding, signing secret and sessions are intact. This is what a ` +
        `hand-written or test device id looks like — see isPlausibleDeviceId for the shapes real ` +
        `clients send.`,
    );
    logSecurityEvent("suspicious_device_binding", {
      userId,
      details:
        `Refused to bind an implausible device id (length ${String(deviceId ?? "").length}) — ` +
        `binding, signing secret and sessions left untouched`,
      severity: "medium",
    }).catch(() => {});
    return { signingSecret: null };
  }

  await db.execute(sql`UPDATE users SET bound_device_id = ${deviceId} WHERE id = ${userId}`);

  try {
    await db.execute(sql`DELETE FROM sessions WHERE sess->>'userId' = ${userId} AND sid != ${currentSid}`);
    await db.execute(sql`DELETE FROM active_sessions WHERE user_id = ${userId} AND session_token != ${currentSid}`);
  } catch (_) {}

  await revokeCredentialsOfReplacedDevice(userId, "device_rebound");

  try {
    const { issueSigningSecret } = await import("./requestSigning.js");
    const issued = await issueSigningSecret(userId, deviceId);
    return { signingSecret: issued.secret };
  } catch (err) {
    console.error(`[DeviceAuth] Failed to issue signing secret for ${userId}:`, err);
    return { signingSecret: null };
  }
}

export async function adminClearDeviceBinding(targetUserId: string, adminId: string, req: any): Promise<void> {
  await db.execute(sql`
    UPDATE users
    SET bound_device_id = NULL,
        account_state = 'PENDING_REACTIVATION',
        reactivation_otp = NULL,
        reactivation_otp_expires_at = NULL
    WHERE id = ${targetUserId}
  `);

  try {
    await db.execute(sql`DELETE FROM sessions WHERE sess->>'userId' = ${targetUserId}`);
    await db.execute(sql`DELETE FROM active_sessions WHERE user_id = ${targetUserId}`);
  } catch (_) {}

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

export function maskEmail(email: string): string {
  const [local, domain] = email.split("@");
  if (!domain) return email;
  return `${local[0]}***@${domain}`;
}

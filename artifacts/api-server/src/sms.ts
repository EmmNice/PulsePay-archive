import { recordProviderFailure } from "./providerDiag.js";
/**
 * PulsePay SMS Service — Termii (Nigerian telecom-grade SMS)
 * Docs: https://developers.termii.com
 *
 * Set TERMII_API_KEY in Railway environment variables.
 * SMS_SENDER_ID defaults to "PulsePay" (must be approved by Termii).
 */

const TERMII_API_KEY = process.env.TERMII_API_KEY;

/**
 * Whether SMS can actually be delivered.
 *
 * Without the key, sendSms() returns early and logs — no error is thrown and no
 * message is sent, so OTP and alert failures are completely silent. Exported so
 * diagnostics can report the gap instead of it being discovered by a user who
 * never receives their OTP.
 */
export const smsConfigured = !!TERMII_API_KEY;

/**
 * Whether SMS can be delivered RIGHT NOW, read at call time.
 *
 * `smsConfigured` above is evaluated at import, so it cannot change without a
 * restart and cannot be exercised by a test that sets the variable. Callers that
 * make a decision on it need the live value.
 */
export function smsDeliverable(): boolean {
  return !!(process.env.TERMII_API_KEY ?? "").trim();
}

/**
 * What happened to a message.
 *
 * `sendSms` used to return `void`, so a caller could not tell a delivered message
 * from a skipped or failed one — the exact shape of the bug that let signup answer
 * "check your email" when nothing had been sent. Now that phone verification is
 * mandatory, a silent SMS failure would strand a customer permanently, so the
 * outcome has to be reportable.
 */
export interface SmsResult {
  ok: boolean;
  skipped?: "not_configured";
  error?: string;
}
const SMS_SENDER_ID = process.env.SMS_SENDER_ID || "PulsePay";

export async function sendSms(phone: string, message: string): Promise<SmsResult> {
  /*
   * Never throws, by design — the same contract as sendEmail. Around thirty
   * callers treat SMS as fire-and-forget alerting, and an alert failure must not
   * roll back the payment it was describing. Callers that CARE must inspect the
   * returned result; `sendVerificationCode` does.
   */
  const apiKey = (process.env.TERMII_API_KEY ?? "").trim();
  if (!apiKey) {
    console.log(`[SMS] TERMII_API_KEY not set — skipping SMS to ${phone}: "${message.slice(0, 50)}..."`);
    return { ok: false, skipped: "not_configured" };
  }

  // Normalize Nigerian phone number → 234XXXXXXXXXX
  let normalized = phone.replace(/\D/g, "");
  if (normalized.startsWith("0")) normalized = "234" + normalized.slice(1);
  if (!normalized.startsWith("234")) normalized = "234" + normalized;

  try {
    const res = await fetch("https://v3.api.termii.com/api/sms/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        to: normalized,
        from: SMS_SENDER_ID,
        sms: message,
        type: "plain",
        channel: "generic",
        api_key: apiKey,
      }),
    });
    const data = await res.json() as any;
    if (data.code === "ok" || data.message_id) {
      console.log(`[SMS] Sent to ${normalized}: "${message.slice(0, 40)}"`);
      return { ok: true };
    }
    const detail = JSON.stringify(data).slice(0, 300);
    console.error(`[SMS] Termii error: ${detail}`);
    recordProviderFailure("sms", "sendSms", { message: `Termii rejected the message: ${detail}` });
    return { ok: false, error: detail };
  } catch (err: any) {
    console.error("[SMS] Failed to send:", err);
    recordProviderFailure("sms", "sendSms", err);
    return { ok: false, error: err?.message ?? "unknown SMS transport error" };
  }
}

// ─── SMS Message Templates ────────────────────────────────────────────────────

export function smsOtp(code: string, expiry = "5 mins"): string {
  return `Your PulsePay verification code is: ${code}. Valid for ${expiry}. Do not share this code with anyone.`;
}

export function smsDebitAlert(amount: string, recipient: string, balance: string): string {
  return `PulsePay Debit: ${amount} sent to ${recipient}. Bal: ${balance}. Not you? Call 0800-PULSE.`;
}

export function smsCreditAlert(amount: string, sender: string, balance: string): string {
  return `PulsePay Credit: ${amount} received from ${sender}. Bal: ${balance}. Thank you for banking with us.`;
}

export function smsLoginAlert(time: string): string {
  return `PulsePay: New sign-in to your account at ${time}. Not you? Secure your account at pulsepay.com.ng/settings`;
}

export function smsAccountLocked(): string {
  return `PulsePay: Your account has been temporarily locked due to multiple failed attempts. Contact support at support@pulsepay.com.ng`;
}

export function smsPasswordChanged(time: string): string {
  return `PulsePay: Your password was changed at ${time}. If this was not you, contact support immediately.`;
}

export function smsTransferPinSet(): string {
  return `PulsePay: Your Transfer PIN has been set successfully. Keep it secure and never share it with anyone.`;
}

export function smsKycApproved(tier: number): string {
  return `PulsePay: Your KYC Tier ${tier} verification has been approved. You now have access to higher transaction limits.`;
}

export function smsBillPaid(service: string, amount: string): string {
  return `PulsePay: ${service} payment of ${amount} was successful. Reference saved in your transaction history.`;
}

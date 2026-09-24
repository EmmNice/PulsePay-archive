import { activeSmsProvider, smsDeliverable as registryDeliverable } from "./sms/registry.js";
import { maskPhoneForLog } from "./sms/phone.js";
import { recordProviderFailure } from "./providerDiag.js";
import type { SmsSendResult } from "./sms/types.js";

export type { SmsProvider, OutboundSms, SmsSendResult, SmsSkipReason } from "./sms/types.js";
export {
  activeSmsProvider,
  activeSmsProviderName,
  activeSmsProviderProblem,
  logSmsProviderStatus,
  overrideSmsProvider,
  resetSmsProviders,
} from "./sms/registry.js";

export function smsDeliverable(): boolean {
  return registryDeliverable();
}

export interface SmsResult {
  ok: boolean;
  skipped?: "not_configured";
  error?: string;
}

export async function sendSms(phone: string, message: string): Promise<SmsResult> {
  const provider = activeSmsProvider();
  if (!provider) {
    console.error(
      `[SMS] no usable provider — skipping SMS to ${maskPhoneForLog(phone)} ` +
        `(${message.length} chars). Check SMS_PROVIDER.`,
    );
    recordProviderFailure("sms", "sendSms", {
      message: "SMS_PROVIDER does not name a provider this build implements.",
    });
    return { ok: false, skipped: "not_configured" };
  }

  const result: SmsSendResult = await provider
    .send({ to: phone, body: message })
    .catch((err: any): SmsSendResult => ({
      ok: false,
      provider: provider.name,
      error: String(err?.message ?? err),
    }));

  if (result.ok) return { ok: true };
  return {
    ok: false,
    ...(result.skipped === "not_configured" || result.skipped === "unsupported_provider"
      ? { skipped: "not_configured" as const }
      : {}),
    ...(result.error ? { error: result.error } : {}),
  };
}

export function smsOtp(code: string, expiry = "5 mins"): string {
  return `Your PulsePay verification code is: ${code}. Valid for ${expiry}. Do not share this code with anyone.`;
}

export function smsCardActivation(code: string): string {
  return `PulsePay: ${code} is your code to add your card to Apple Pay or Google Pay. Do not share this code with anyone.`;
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

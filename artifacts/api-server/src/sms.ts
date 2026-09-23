/**
 * PulsePay SMS — the domain layer.
 * ─────────────────────────────────────────────────────────────────────────────
 * Templates, and one `sendSms` that hands a finished message to whichever courier is configured.
 * The vendor lives in `sms/providers/`, selected by `sms/registry.ts` from `SMS_PROVIDER`.
 *
 * ## What changed, and why it needed to
 *
 * This file used to BE the Termii integration: a module-level `const TERMII_API_KEY`, an inline
 * `fetch` to `v3.api.termii.com`, and a Termii-shaped body. Seven other modules then read
 * `TERMII_API_KEY` directly to decide things that had nothing to do with Termii — whether phone
 * verification could complete, whether the sandbox OTP was armed, what readiness should report.
 * So "change the SMS provider" was not a configuration change; it was an edit to the signup flow,
 * the readiness report and the security telemetry.
 *
 * `email/` had already solved exactly this, and its own header records the same starting state.
 * This mirrors it: a port, a registry, config through getters, and templates kept OUT of the
 * provider because a courier knows how to move a message, not what a PulsePay OTP is.
 *
 * ## The contract callers depend on
 *
 * `sendSms` NEVER throws. Its callers treat SMS as fire-and-forget alerting, and an alert failure
 * must not roll back the payment it was describing. Callers that care inspect the result —
 * `sendVerificationCode` does, and must, because phone verification is mandatory and a silent
 * failure would strand a customer permanently.
 */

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

/**
 * Whether SMS can be delivered RIGHT NOW.
 *
 * The one question the rest of the platform asks, and it is asked of the CAPABILITY rather than of
 * a vendor. `contactVerification.ts` gates mandatory phone verification on this, and
 * `sandboxPhoneCode()` disarms the fixed sandbox code on it, so its meaning is load-bearing in two
 * places that are not about SMS at all.
 *
 * There used to be a second export, `smsConfigured`, evaluated at import. It could not change
 * without a restart, could not be exercised by a test that set the variable, and disagreed with
 * this function — the exact snapshot bug `email/config.ts` documents. Deleted rather than kept as
 * an alias: two names for one question is how they drift apart again.
 */
export function smsDeliverable(): boolean {
  return registryDeliverable();
}

/**
 * What happened to a message.
 *
 * Preserved shape — `{ ok, skipped?, error? }` — so the four call sites and their tests are
 * unchanged. `provider` is available on the richer `SmsSendResult` the port returns, for
 * diagnostics that want to know which courier carried it.
 */
export interface SmsResult {
  ok: boolean;
  skipped?: "not_configured";
  error?: string;
}

export async function sendSms(phone: string, message: string): Promise<SmsResult> {
  const provider = activeSmsProvider();
  if (!provider) {
    /*
     * `SMS_PROVIDER` names something this build cannot resolve. Deliberately NOT falling back to a
     * default courier — see `activeSmsProviderProblem` — so the failure is visible instead of
     * being quietly served by the provider the operator was trying to move away from.
     */
    console.error(
      `[SMS] no usable provider — skipping SMS to ${maskPhoneForLog(phone)} ` +
        `(${message.length} chars). Check SMS_PROVIDER.`,
    );
    recordProviderFailure("sms", "sendSms", {
      message: "SMS_PROVIDER does not name a provider this build implements.",
    });
    return { ok: false, skipped: "not_configured" };
  }

  // The provider is contractually forbidden from throwing, but a bug there must not become a
  // rolled-back payment in a caller that only wanted to send an alert.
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

// ─── SMS Message Templates ────────────────────────────────────────────────────
//
// Deliberately here and not on the provider port. A courier moves a message; it does not know what
// a PulsePay OTP or a debit alert is. Same boundary `email/types.ts` draws for ticket emails.

export function smsOtp(code: string, expiry = "5 mins"): string {
  return `Your PulsePay verification code is: ${code}. Valid for ${expiry}. Do not share this code with anyone.`;
}

/**
 * The code a customer types into Apple Pay / Google Pay to add their card.
 *
 * White-label: names the destination wallet, never how the code reached us. Do-not-share, because
 * it authorises adding the card to a phone wallet.
 */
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

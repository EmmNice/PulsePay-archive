/**
 * The SMS provider port.
 * ─────────────────────────────────────────────────────────────────────────────
 * Mirrors `email/types.ts` deliberately, which in turn mirrors `webhooks/registry.ts`. Three
 * instances of one shape is a pattern; a fourth shape would be a decision nobody made.
 *
 * ## Why SMS gets its own registry rather than joining `ProviderCapabilities`
 *
 * `payment/config/ProviderCapabilities.ts` is typed to money: its `Capability` union is six
 * money movements, its records are keyed on the `ProviderName` union from `IPaymentProvider`, and it
 * carries `RETIRED_PROVIDERS`, `legacyOverride` and settlement-economics machinery. Putting an SMS
 * vendor in there would drag OTP delivery through all of it.
 *
 * Email already faced the same question and answered it the same way, and the state `sms.ts` was in
 * was character-for-character the state `email.ts` was in before its refactor: a module-level
 * `const TERMII_API_KEY`, an inline `fetch` to one vendor's host, and seven other modules reading
 * that env var directly to decide unrelated things.
 *
 * ## What is NOT on this port
 *
 * Templates. `smsOtp()`, `smsCreditAlert()` and the rest stay in the domain layer, exactly as
 * `email/types.ts` keeps `sendTicketAcknowledgement` off the email port: a provider knows how to
 * move a message, not what a PulsePay OTP is. The provider receives a finished `OutboundSms`.
 */

/**
 * Why a send did not happen.
 *
 * Distinguished from a failure because "no key configured" is an operator problem and "provider
 * returned 500" is an incident, and collapsing them is how a silently-unconfigured sender goes
 * unnoticed — the same reasoning as `SendSkipReason` for email.
 */
export type SmsSkipReason = "not_configured" | "no_recipient" | "unsupported_provider";

export interface OutboundSms {
  /** The destination, in whatever form the caller has. Normalisation is the provider's job. */
  to: string;
  /** The finished message body. Never logged — see the masking rules in `sms.ts`. */
  body: string;
}

export interface SmsSendResult {
  ok: boolean;
  /** Which provider carried it. Diagnostics only. */
  provider: string;
  skipped?: SmsSkipReason;
  /**
   * Safe error summary. Adapters MUST NOT put credentials, authorization headers, full request
   * bodies or any part of the MESSAGE in here — it is logged, and an OTP in a log is an OTP leak.
   */
  error?: string;
}

export interface SmsProvider {
  /** URL slug and the value of `SMS_PROVIDER` that selects it. */
  readonly name: string;
  /**
   * True when send credentials are present.
   *
   * ── THIS FLAG IS LOAD-BEARING BEYOND DELIVERY ──────────────────────────────
   *
   * `sandboxPhoneCode()` returns null the moment any provider reports `enabled`, which disarms the
   * fixed sandbox OTP. So a provider that claims to be configured while its transport is broken
   * does not merely fail to send — it also removes the fallback, and phone verification is
   * mandatory. The result is a total signup outage at the one step a customer cannot work around.
   *
   * A provider must therefore report `enabled` only when it is genuinely able to deliver.
   */
  readonly enabled: boolean;
  /** MUST NOT throw, ever. Failures are returned as `ok: false`. */
  send(message: OutboundSms): Promise<SmsSendResult>;
}

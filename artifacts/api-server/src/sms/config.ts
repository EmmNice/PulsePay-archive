/**
 * SMS configuration, read through getters.
 * ─────────────────────────────────────────────────────────────────────────────
 * Getters, never module-load constants. `sms.ts` had `const TERMII_API_KEY = process.env.…` at the
 * top, and `email/config.ts` already records why that is wrong: it is a snapshot that cannot change
 * without a restart and cannot be exercised by a test that sets the variable. That is exactly why
 * `sms.ts` needed both a `smsConfigured` const and a `smsDeliverable()` function that disagreed
 * with each other.
 */

export const SUPPORTED_SMS_PROVIDERS = ["termii"] as const;

/**
 * Providers PulsePay intends to use but has not implemented.
 *
 * `vtpass` is here rather than in `SUPPORTED_SMS_PROVIDERS` on purpose. VTpass's Messaging API is a
 * SEPARATE product from the bills API — its own dashboard, its own `X-Token`/`X-Secret` key pair,
 * not the `api-key`/`public-key`/`secret-key` triple the bills integration uses — and its send
 * endpoint and request body are not in the public documentation. Guessing them would be
 * unusually dangerous here: see the note on `SmsProvider.enabled`, because a provider that reports
 * itself configured while its transport is wrong ALSO disarms the sandbox OTP fallback, turning a
 * delivery bug into a total signup outage.
 *
 * Announcing it means `SMS_PROVIDER=vtpass` produces a clear, actionable message instead of a
 * silent fallback to Termii. Same mechanism `ANNOUNCED_EMAIL_PROVIDERS` uses for `pulseassist`.
 */
export const ANNOUNCED_SMS_PROVIDERS = ["vtpass"] as const;

export type SupportedSmsProvider = (typeof SUPPORTED_SMS_PROVIDERS)[number];

/** Trimmed, with empty treated as absent — a blank env var is not configuration. */
function env(name: string): string | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

export const smsConfig = {
  /**
   * Which provider to use. Defaults to `termii` so every existing deployment keeps working with no
   * new variable — the same courtesy `EMAIL_PROVIDER` extends by defaulting to `resend`.
   */
  get providerName(): string {
    return (env("SMS_PROVIDER") ?? "termii").toLowerCase();
  },
  get providerSupported(): boolean {
    return (SUPPORTED_SMS_PROVIDERS as readonly string[]).includes(this.providerName);
  },
  get providerAnnounced(): boolean {
    return (ANNOUNCED_SMS_PROVIDERS as readonly string[]).includes(this.providerName);
  },

  /**
   * The sender name shown on the handset.
   *
   * Shared across providers because it is a property of PulsePay, not of the courier — though each
   * provider must have it approved separately, which is worth knowing before a switch.
   */
  get senderId(): string {
    return env("SMS_SENDER_ID") ?? "PulsePay";
  },

  termii: {
    get apiKey(): string {
      return env("TERMII_API_KEY") ?? "";
    },
    get baseUrl(): string {
      return (env("TERMII_BASE_URL") ?? "https://v3.api.termii.com").replace(/\/+$/, "");
    },
    get configured(): boolean {
      return !!smsConfig.termii.apiKey;
    },
  },
} as const;

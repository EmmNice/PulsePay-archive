export const SUPPORTED_SMS_PROVIDERS = ["termii"] as const;

/** Providers named in configuration ahead of an implementation. None at present. */
export const ANNOUNCED_SMS_PROVIDERS: readonly string[] = [];

export type SupportedSmsProvider = (typeof SUPPORTED_SMS_PROVIDERS)[number];

function env(name: string): string | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

export const smsConfig = {
  get providerName(): string {
    return (env("SMS_PROVIDER") ?? "termii").toLowerCase();
  },
  get providerSupported(): boolean {
    return (SUPPORTED_SMS_PROVIDERS as readonly string[]).includes(this.providerName);
  },
  get providerAnnounced(): boolean {
    return (ANNOUNCED_SMS_PROVIDERS as readonly string[]).includes(this.providerName);
  },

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

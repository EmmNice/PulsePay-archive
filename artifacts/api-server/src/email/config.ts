/**
 * Email configuration, read from the environment on every access.
 *
 * Getters rather than captured constants, matching ai/config/AIConfig and
 * payment/config/PaymentConfig: tests change process.env between cases, and a
 * module-load snapshot silently ignores them. The old `const RESEND_API_KEY =
 * process.env.RESEND_API_KEY` at the top of email.ts was exactly that snapshot,
 * which is why nothing could test the unconfigured path without reimporting the
 * module.
 */

/** Providers this build can actually talk to. */
export const SUPPORTED_EMAIL_PROVIDERS = ["resend"] as const;
export type SupportedEmailProvider = (typeof SUPPORTED_EMAIL_PROVIDERS)[number];

/**
 * Provider slugs that are planned but not yet implementable.
 *
 * PulseAssist is listed here rather than registered as an adapter because its
 * email API does not exist yet. Selecting it fails loudly with an explanation
 * instead of silently falling back to Resend — a fallback would mean a deployment
 * that believes it has switched providers while still sending through the old one,
 * which is worse than an outage because it is invisible.
 *
 * The variable names it will read are documented in `docs/EMAIL_PROVIDER.md`. No
 * endpoint, payload or signature scheme is guessed at here; when the real API is
 * published, the adapter is a new file in providers/ and one line in registry.ts.
 */
export const ANNOUNCED_EMAIL_PROVIDERS = ["pulseassist"] as const;

function env(name: string): string | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  // Railway values are pasted by hand; a trailing space in an API key produces an
  // opaque 401 that looks like a revoked credential.
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

interface EmailConfigShape {
  /** Raw EMAIL_PROVIDER value, lower-cased. Defaults to "resend". */
  readonly providerName: string;
  /** True when providerName names an adapter this build has. */
  readonly providerSupported: boolean;
  /** True when providerName is a known-but-unbuilt provider. */
  readonly providerAnnounced: boolean;
  /** The From header for all outbound mail. */
  readonly from: string;
  /** Address customers are invited to reply to, and the inbound mailbox. */
  readonly supportEmail: string | undefined;
  /** Where SLA-breach alerts go. */
  readonly escalationEmail: string | undefined;
  /** Public origin used in email links. */
  readonly appOrigin: string;
  readonly resend: {
    readonly apiKey: string | undefined;
    readonly webhookSecret: string | undefined;
    readonly baseUrl: string;
    readonly configured: boolean;
    readonly inboundConfigured: boolean;
  };
}

export const emailConfig: EmailConfigShape = {
  /**
   * Which provider is active.
   *
   * Defaults to "resend" so an existing deployment that has never heard of
   * EMAIL_PROVIDER keeps working unchanged — this refactor must not require a new
   * variable before email starts flowing again.
   */
  get providerName(): string {
    return (env("EMAIL_PROVIDER") ?? "resend").toLowerCase();
  },

  get providerSupported(): boolean {
    return (SUPPORTED_EMAIL_PROVIDERS as readonly string[]).includes(emailConfig.providerName);
  },

  get providerAnnounced(): boolean {
    return (ANNOUNCED_EMAIL_PROVIDERS as readonly string[]).includes(emailConfig.providerName);
  },

  get from(): string {
    return env("EMAIL_FROM") ?? "PulsePay <info@pulsepay.com.ng>";
  },

  get supportEmail(): string | undefined {
    return env("SUPPORT_EMAIL");
  },

  get escalationEmail(): string | undefined {
    return env("SUPPORT_ESCALATION_EMAIL") ?? env("ADMIN_EMAIL");
  },

  get appOrigin(): string {
    return env("APP_ORIGIN") ?? env("PUBLIC_ORIGIN") ?? "https://pulsepay.com.ng";
  },

  resend: {
    get apiKey(): string | undefined {
      return env("RESEND_API_KEY");
    },
    get webhookSecret(): string | undefined {
      return env("RESEND_WEBHOOK_SECRET");
    },
    get baseUrl(): string {
      return env("RESEND_BASE_URL") ?? "https://api.resend.com";
    },
    get configured(): boolean {
      return !!emailConfig.resend.apiKey;
    },
    /**
     * Inbound needs the signing secret specifically. An API key alone cannot
     * verify a webhook, and treating "we can send" as "we can safely receive"
     * would mean accepting unauthenticated mail into the ticket system.
     */
    get inboundConfigured(): boolean {
      return !!emailConfig.resend.webhookSecret;
    },
  },
};

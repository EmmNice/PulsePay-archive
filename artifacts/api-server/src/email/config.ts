export const SUPPORTED_EMAIL_PROVIDERS = ["resend", "ses"] as const;
export type SupportedEmailProvider = (typeof SUPPORTED_EMAIL_PROVIDERS)[number];

export const ANNOUNCED_EMAIL_PROVIDERS = ["pulseassist"] as const;

export const EMAIL_DELIVERY_MODES = ["live", "sandbox", "test"] as const;
export type EmailDeliveryMode = (typeof EMAIL_DELIVERY_MODES)[number];

export const DEFAULT_TRANSACTIONAL_FROM = "PulsePay <no-reply@pulsepay.com.ng>";

export const DEFAULT_SECURITY_FROM = "PulsePay Security <security@pulsepay.com.ng>";
export const DEFAULT_SUPPORT_ADDRESS = "support@pulsepay.com.ng";

function env(name: string): string | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

interface EmailConfigShape {
  readonly providerName: string;
  readonly providerSupported: boolean;
  readonly providerAnnounced: boolean;
  readonly from: string;
  readonly securityFrom: string;
  readonly transactionalFrom: string;
  readonly transactionalReplyTo: string;
  readonly deliveryMode: EmailDeliveryMode;
  readonly sandboxRecipient: string | undefined;
  readonly supportEmail: string | undefined;
  readonly customerInboxEmail: string;
  readonly internalAlertEmail: string | undefined;
  readonly appOrigin: string;
  readonly ses: {
    readonly region: string | undefined;
    readonly accessKeyId: string | undefined;
    readonly secretAccessKey: string | undefined;
    readonly sessionToken: string | undefined;
    readonly configurationSet: string | undefined;
    readonly snsTopicArn: string | undefined;
    readonly credentialsExplicit: boolean;
    readonly configured: boolean;
    readonly eventsConfigured: boolean;
  };
  readonly resend: {
    readonly apiKey: string | undefined;
    readonly webhookSecret: string | undefined;
    readonly baseUrl: string;
    readonly configured: boolean;
    readonly inboundConfigured: boolean;
  };
}

export const emailConfig: EmailConfigShape = {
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

  get securityFrom(): string {
    return env("EMAIL_FROM_SECURITY") ?? DEFAULT_SECURITY_FROM;
  },

  get transactionalFrom(): string {
    return env("EMAIL_FROM_TRANSACTIONAL") ?? DEFAULT_TRANSACTIONAL_FROM;
  },

  get transactionalReplyTo(): string {
    return env("EMAIL_REPLY_TO") ?? env("SUPPORT_EMAIL") ?? DEFAULT_SUPPORT_ADDRESS;
  },

  get deliveryMode(): EmailDeliveryMode {
    const explicit = env("EMAIL_DELIVERY_MODE")?.toLowerCase();
    if (explicit && (EMAIL_DELIVERY_MODES as readonly string[]).includes(explicit)) {
      return explicit as EmailDeliveryMode;
    }
    const nodeEnv = (env("NODE_ENV") ?? "development").toLowerCase();
    if (nodeEnv === "test") return "test";
    if (nodeEnv === "production") return "live";
    return "sandbox";
  },

  get sandboxRecipient(): string | undefined {
    return env("EMAIL_SANDBOX_RECIPIENT");
  },

  get supportEmail(): string | undefined {
    return env("SUPPORT_EMAIL");
  },

  get customerInboxEmail(): string {
    return env("SUPPORT_EMAIL") ?? DEFAULT_SUPPORT_ADDRESS;
  },

  get internalAlertEmail(): string | undefined {
    return env("INTERNAL_ALERT_EMAIL") ?? env("ALERT_EMAIL") ?? env("SUPPORT_ESCALATION_EMAIL");
  },

  get appOrigin(): string {
    return env("APP_ORIGIN") ?? env("PUBLIC_ORIGIN") ?? "https://pulsepay.com.ng";
  },

  ses: {
    get region(): string | undefined {
      return env("SES_REGION") ?? env("AWS_REGION");
    },
    get accessKeyId(): string | undefined {
      return env("SES_ACCESS_KEY_ID") ?? env("AWS_ACCESS_KEY_ID");
    },
    get secretAccessKey(): string | undefined {
      return env("SES_SECRET_ACCESS_KEY") ?? env("AWS_SECRET_ACCESS_KEY");
    },
    get sessionToken(): string | undefined {
      return env("SES_SESSION_TOKEN") ?? env("AWS_SESSION_TOKEN");
    },
    get configurationSet(): string | undefined {
      return env("SES_CONFIGURATION_SET");
    },
    get snsTopicArn(): string | undefined {
      return env("SES_SNS_TOPIC_ARN");
    },
    get credentialsExplicit(): boolean {
      return !!(emailConfig.ses.accessKeyId && emailConfig.ses.secretAccessKey);
    },
    get configured(): boolean {
      return !!emailConfig.ses.region;
    },
    get eventsConfigured(): boolean {
      return !!emailConfig.ses.snsTopicArn;
    },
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
    get inboundConfigured(): boolean {
      return !!emailConfig.resend.webhookSecret;
    },
  },
};

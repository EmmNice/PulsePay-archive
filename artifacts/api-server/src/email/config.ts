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
export const SUPPORTED_EMAIL_PROVIDERS = ["resend", "ses"] as const;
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

/**
 * How much of the real world this deployment is allowed to mail.
 *
 *   live    — send to the address on the message. Production only.
 *   sandbox — redirect everything to one inbox, or refuse if none is configured.
 *   test    — the unit-test transport. No network, so nothing to protect.
 */
export const EMAIL_DELIVERY_MODES = ["live", "sandbox", "test"] as const;
export type EmailDeliveryMode = (typeof EMAIL_DELIVERY_MODES)[number];

/**
 * The default transactional identity.
 *
 * Hard-coded to the apex domain rather than read from a variable with no default,
 * because the alternative to "we know our own no-reply address" is every system
 * email silently falling back to the support mailbox — which is the state this
 * exists to end.
 */
export const DEFAULT_TRANSACTIONAL_FROM = "PulsePay <no-reply@pulsepay.com.ng>";

/**
 * The sender for anything about the security of an account.
 *
 * Named `PulsePay Security` so the display name says it too — most inbox clients show the
 * display name and hide the address, so a sender that only differs in the local part is
 * invisible to the customer it is meant to teach.
 */
export const DEFAULT_SECURITY_FROM = "PulsePay Security <security@pulsepay.com.ng>";
export const DEFAULT_SUPPORT_ADDRESS = "support@pulsepay.com.ng";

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
  /** The From header for mail that does not name its own sender. */
  readonly from: string;
  /**
   * Sender for anything about the security of an account — password resets, sign-in
   * alerts, verification codes, closure notices. See the getter for why it is separate.
   */
  readonly securityFrom: string;
  /** The From header for system-generated mail. Non-replyable. */
  readonly transactionalFrom: string;
  /** The Reply-To put on system-generated mail, pointing at a mailbox humans read. */
  readonly transactionalReplyTo: string;
  /** Whether real recipients may be mailed. See email/delivery.ts. */
  readonly deliveryMode: EmailDeliveryMode;
  /** In sandbox mode, the single address every message is redirected to. */
  readonly sandboxRecipient: string | undefined;
  /** Address customers are invited to reply to, and the inbound mailbox. */
  readonly supportEmail: string | undefined;
  /**
   * Where mail FROM CUSTOMERS goes — enquiries, complaints, ticket correspondence.
   * Always resolves, so a customer's message can never have nowhere to land.
   */
  readonly customerInboxEmail: string;
  /**
   * Where machine-generated operational alerts go. `undefined` means "do not email at
   * all — the console and the admin panel are the channel". See the getter.
   */
  readonly internalAlertEmail: string | undefined;
  /** Public origin used in email links. */
  readonly appOrigin: string;
  readonly ses: {
    readonly region: string | undefined;
    readonly accessKeyId: string | undefined;
    readonly secretAccessKey: string | undefined;
    readonly sessionToken: string | undefined;
    readonly configurationSet: string | undefined;
    readonly snsTopicArn: string | undefined;
    /** True only when BOTH key and secret are present. See the getter. */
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

  /**
   * Who SECURITY mail comes from.
   *
   * ## Why this is not `from` or `transactionalFrom`
   *
   * A password reset arrived from `info@pulsepay.com.ng` — the mailbox support staff work
   * out of, and the address a customer would use to ask a question. That is the wrong
   * sender for the one class of message an attacker most wants to imitate.
   *
   * Every bank uses a dedicated security sender, and the reason is teachable: a customer
   * who learns that password resets, sign-in alerts and PIN changes always come from
   * `security@` has a rule they can apply. "It came from the same address as the
   * newsletter" is not a rule. It also means a compromised marketing or support mailbox
   * cannot be used to send something that looks like a credential email.
   *
   * Falls back to a literal rather than chaining to `from`, for the same reason
   * `transactionalFrom` does: a deployment that already sets `EMAIL_FROM=…info@…` would
   * otherwise keep sending password resets from the support mailbox and the change would
   * appear to have been made while changing nothing.
   *
   * NOTE for deployment: this needs no new provider setup — DKIM and SPF are verified for
   * the DOMAIN, so any mailbox at it is already authorised to send. What it does need is
   * for replies to `security@pulsepay.com.ng` to reach a human, because a customer whose
   * account is being attacked will reply to whatever address warned them.
   */
  get securityFrom(): string {
    return env("EMAIL_FROM_SECURITY") ?? DEFAULT_SECURITY_FROM;
  },

  /**
   * Who system-generated mail comes from.
   *
   * Falls back to the no-reply default and NOT to `emailConfig.from`. Chaining to
   * `from` would look tidier and would quietly reinstate the bug: a deployment that
   * has `EMAIL_FROM=…info@…` set — which every existing one does — would keep
   * sending KYC decisions and debit alerts from the mailbox support staff work out
   * of, and the switch to no-reply would appear to have been made while changing
   * nothing.
   */
  get transactionalFrom(): string {
    return env("EMAIL_FROM_TRANSACTIONAL") ?? DEFAULT_TRANSACTIONAL_FROM;
  },

  /**
   * The human mailbox for this deployment.
   *
   * ## No longer a default Reply-To header
   *
   * This used to be injected as the `Reply-To` on every transactional email, on the
   * reasoning that a `From` nobody reads plus no `Reply-To` means a customer
   * answering "Didn't authorise this?" is heard by no one.
   *
   * That reasoning was overruled deliberately: it made every automated alert
   * repliable straight into the support queue, so system notifications arrived as
   * replies among real tickets. Automated mail is now genuinely no-reply, and the
   * route to a human is the "Email us" and "Support" links in the footer of the
   * branded shell — present on every template, and a deliberate click.
   *
   * It still resolves, because it is a real address and two things use it: the
   * support layer, which sets Reply-To explicitly for ticket correspondence, and the
   * email self-test, which needs a mailbox an operator can actually open (sending a
   * deliverability probe to `no-reply@` would report success into a void).
   *
   * See `email/send.ts` for the full account, including the accepted cost.
   */
  get transactionalReplyTo(): string {
    return env("EMAIL_REPLY_TO") ?? env("SUPPORT_EMAIL") ?? DEFAULT_SUPPORT_ADDRESS;
  },

  /**
   * Resolved delivery mode.
   *
   * `EMAIL_DELIVERY_MODE` is checked first and is the only way to mark a staging
   * deployment, because staging runs with `NODE_ENV=production` (Railway sets it,
   * and so do the build tooling and half the libraries in the stack). Inferring
   * "this is not production" from NODE_ENV alone would classify staging as live and
   * let a rehearsal mail real customers.
   */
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

  /**
   * The mailbox a customer's own words arrive in.
   *
   * Separated from `internalAlertEmail` below because they are opposites, and collapsing them
   * is what caused the incident this pair exists to prevent. Falls back to a real literal
   * rather than resolving to `undefined`: a guest enquiry with no recipient is a customer
   * writing to us and nobody reading it, which is worse than a misfiled email.
   */
  get customerInboxEmail(): string {
    return env("SUPPORT_EMAIL") ?? DEFAULT_SUPPORT_ADDRESS;
  },

  /**
   * Where machine-generated operational alerts go.
   *
   * ## Why this deliberately does NOT fall back to `ADMIN_EMAIL`
   *
   * It used to, as `escalationEmail = SUPPORT_ESCALATION_EMAIL ?? ADMIN_EMAIL`, and that single
   * `??` is the whole defect. `ADMIN_EMAIL` is an IDENTITY: `localAuth.ts` compares it to decide
   * who the founder is, and `routes.ts` uses it to find the break-glass account. It is the
   * address a human works out of. Chaining an alert destination onto it means "who is the
   * superadmin" silently answers "where do the robots write", and the founder's support mailbox
   * becomes a log file.
   *
   * Measured, not assumed: of the last 100 messages this deployment sent, 30 were operational
   * mail delivered to `info@pulsepay.com.ng` — 24 of them repetitions of ONE stuck transfer, plus
   * four overdue-case alerts and a security event. Zero were from a customer. On a 100-a-day plan
   * that is a third of the quota spent telling one person things a console already told them,
   * and it displaces the password reset or debit alert a customer has no other way to receive.
   *
   * The trap that made this inevitable, and the reason breaking the chain matters more than
   * clearing the variable: `audit-suite.ts` raises a HIGH severity finding when `ADMIN_EMAIL` is
   * unset, and `startup-validation.ts` warns about it. So an operator following PulsePay's own
   * advice would set it — and silently re-point every operational alert at whatever address they
   * chose. The variable is currently unset in production, which is the only reason the flood
   * stopped; that is luck, not design. This getter removes the coupling instead.
   *
   * `ALERT_EMAIL` and `SUPPORT_ESCALATION_EMAIL` are both kept, because unlike `ADMIN_EMAIL`
   * they are purpose-built alert destinations — naming one says "send robot mail here" and
   * nothing else.
   *
   * ## `undefined` is a valid, and the DEFAULT, configuration
   *
   * Not a misconfiguration to be warned about. The owner's instruction, recorded twice in this
   * codebase already: *"this notification should only be in admin panel not our email"* and
   * *"email should be reserved for messages customers actually send to support"*. Every
   * operational condition is written to `security_events` and to the support queue, both of
   * which the admin panel renders, before email is ever considered. The audit trail does not
   * depend on this being set — only the interruption does.
   */
  get internalAlertEmail(): string | undefined {
    return env("INTERNAL_ALERT_EMAIL") ?? env("ALERT_EMAIL") ?? env("SUPPORT_ESCALATION_EMAIL");
  },

  get appOrigin(): string {
    return env("APP_ORIGIN") ?? env("PUBLIC_ORIGIN") ?? "https://pulsepay.com.ng";
  },

  /**
   * Amazon SES.
   *
   * ## Why the credential pair is all-or-nothing
   *
   * `credentialsExplicit` is true only when BOTH the key and the secret are present. A half-set pair
   * is the failure this shape exists to prevent: passing an access key with an undefined secret
   * produces an opaque signature error, while omitting the credentials entirely activates the SDK's
   * default chain, which is what an IAM instance role needs. Those are different intents and one
   * missing variable must not silently turn the first into the second. `S3Adapter` learned this the
   * hard way — see `fix/s3-credential-pair-resolution`.
   *
   * ## Why there is no SES_FROM
   *
   * The sender identity is `emailConfig.transactionalFrom` / `securityFrom` exactly as it is for
   * Resend. A provider-specific From would mean switching providers silently changed who the mail
   * appears to come from, which is the coupling the adapter interface exists to prevent.
   */
  ses: {
    get region(): string | undefined {
      // No default. A wrong region is a signature failure with a confusing message, and SES
      // identities are per-region — guessing one would verify against a region that has no identity.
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
    /**
     * The SES configuration set that routes bounce/complaint notifications.
     *
     * Optional, and its absence is worth understanding: without a configuration set publishing
     * events to SNS, SES delivers mail but PulsePay never learns about a bounce — so
     * `email_suppressions` stays empty and the same dead addresses are mailed forever. The readiness
     * endpoint reports it for that reason.
     */
    get configurationSet(): string | undefined {
      return env("SES_CONFIGURATION_SET");
    },
    /**
     * The SNS topic ARN that delivery notifications must come from.
     *
     * REQUIRED for SES delivery events to be accepted, and the verifier refuses when it is absent.
     * A valid SNS signature proves only that AWS sent the message — anybody with an AWS account can
     * get AWS to sign a payload — so without pinning the topic, a forged bounce for a customer's
     * address would verify and stop their security mail. See `snsSignature.ts`.
     */
    get snsTopicArn(): string | undefined {
      return env("SES_SNS_TOPIC_ARN");
    },
    get credentialsExplicit(): boolean {
      return !!(emailConfig.ses.accessKeyId && emailConfig.ses.secretAccessKey);
    },
    /**
     * Whether SES can be used at all.
     *
     * Region only. Credentials may legitimately come from the SDK's default chain (an instance role,
     * a task role), so requiring them here would refuse a correctly configured deployment.
     */
    get configured(): boolean {
      return !!emailConfig.ses.region;
    },
    /**
     * Whether delivery events can be accepted.
     *
     * Named for what it gates rather than "inbound", because SES inbound MAIL is a different
     * integration this build does not have. Conflating them is how an operator concludes that
     * switching to SES keeps support tickets working.
     */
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

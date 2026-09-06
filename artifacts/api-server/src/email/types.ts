/**
 * Provider-agnostic email contract.
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THIS EXISTS
 *
 * Before this module, email was Resend. Not "email, currently delivered by
 * Resend" — Resend. `sendEmail` posted to api.resend.com inline, and seven other
 * modules read `process.env.RESEND_API_KEY` directly to decide whether email was
 * possible at all. Swapping providers meant editing all of them and hoping none
 * were missed.
 *
 * The support case system must outlive its email vendor. Tickets, references,
 * conversations, statuses, the audit timeline and customer history are PulsePay's
 * records; the provider is a courier. Changing courier is a configuration change.
 *
 * ── WHAT IS AND IS NOT ON THIS PORT ──────────────────────────────────────────
 *
 * A provider knows how to move an email and how to read one. It does NOT know
 * what a ticket is.
 *
 * So `sendTicketAcknowledgement` and `sendTicketReply` are deliberately NOT
 * methods here, even though both are required capabilities of the system. If they
 * were, every future provider would have to re-implement PulsePay's
 * acknowledgement copy, its SLA wording and its reference formatting — and two
 * providers would inevitably word the same acknowledgement differently. That is
 * the coupling this file exists to prevent, pointing the other way.
 *
 * Instead the support layer composes those messages from its own templates
 * (`support/notify.ts`) and hands the courier a finished `OutboundEmail`. The
 * capabilities the brief lists map onto the layers like this:
 *
 *   send email                      → EmailProvider.send            (here)
 *   receive inbound webhook events  → EmailProvider.verifyInbound   (here)
 *                                     EmailProvider.parseInbound    (here)
 *   identify provider message/event → SendResult.providerMessageId  (here)
 *                                     NormalizedInboundEmail.providerEventId
 *   normalise into support format   → NormalizedInboundEmail        (here)
 *   attachments where supported     → EmailProviderCapabilities     (here)
 *   send ticket acknowledgement     → support/notify.ts             (domain)
 *   send ticket replies             → support/notify.ts             (domain)
 *   process customer replies        → support/inboundEmail.ts       (domain)
 *
 * ── ADDING A PROVIDER ────────────────────────────────────────────────────────
 * 1. Implement `EmailProvider` in email/providers/.
 * 2. Register it in email/registry.ts.
 * Nothing in support/ changes. No schema changes. No ticket migration.
 */

/** A file going out. Content is raw bytes; the adapter encodes as its API requires. */
export interface OutboundAttachment {
  filename: string;
  content: Buffer;
  contentType?: string;
}

/**
 * An email to send, in PulsePay's terms rather than any provider's.
 *
 * Note `headers`: RFC-5322 threading headers are expressed here as their standard
 * names (`In-Reply-To`, `References`) because those are an email-protocol concept,
 * not a vendor concept. An adapter maps them onto whatever its API calls them.
 */
export interface OutboundEmail {
  to: string;
  subject: string;
  html: string;
  /**
   * Sender identity, as `Name <addr@host>`. Omitted means `emailConfig.from`.
   *
   * Per-message rather than global because PulsePay sends from two identities and
   * the difference is not cosmetic. System events go out as `no-reply@` so that a
   * customer replying to a debit alert is told to use support instead of dropping
   * their reply into an unread mailbox; ticket correspondence goes out as the
   * support address precisely BECAUSE replies to it must arrive and thread. One
   * global From cannot express both, and picking either one breaks the other half.
   */
  from?: string;
  /** Plain-text alternative. Some providers derive it; those may ignore this. */
  text?: string;
  replyTo?: string;
  /** Standard RFC-5322 headers. Used for reply threading. */
  headers?: Record<string, string>;
  attachments?: OutboundAttachment[];
}

/**
 * Why a send did not happen. Distinguished from a failure because "no key
 * configured" is an operator problem and "provider returned 500" is an incident,
 * and collapsing them is how a silently-unconfigured mailer goes unnoticed.
 */
export type SendSkipReason =
  | "not_configured"
  | "no_recipient"
  | "unsupported_provider"
  /**
   * A non-production deployment refused to mail a real customer. Distinct from the
   * others because it is neither an operator problem nor an incident — it is the
   * guard working. See email/delivery.ts.
   */
  | "sandbox_blocked";

export interface SendResult {
  ok: boolean;
  /**
   * The provider's id for the message just sent, when it returns one.
   *
   * Stored against the ticket message so a later inbound reply carrying
   * `In-Reply-To: <this>` can be threaded onto the right case even when the
   * customer has stripped the reference out of the subject.
   */
  providerMessageId: string | null;
  /** Which provider carried it. Diagnostics only. */
  provider: string;
  /** Set when the send was deliberately not attempted. */
  skipped?: SendSkipReason;
  /**
   * Safe error summary. Adapters MUST NOT put credentials, Authorization headers
   * or full request bodies in here — it is logged.
   */
  error?: string;
}

/** Everything an adapter needs to inspect an inbound provider request. */
export interface InboundEmailContext {
  /** Lower-cased header map. */
  headers: Record<string, string | string[] | undefined>;
  /** Parsed JSON body. */
  body: Record<string, any>;
  /**
   * Exact bytes as received. Required for signature schemes, which sign the raw
   * payload — re-serialising parsed JSON changes key order and whitespace and
   * will fail verification even when the request is genuine.
   */
  rawBody?: Buffer | string;
  query: Record<string, any>;
}

export interface InboundVerification {
  valid: boolean;
  /** Safe reason for rejection, for security telemetry. Never echoed to the caller. */
  reason?: string;
}

/** Inbound attachment metadata. Bytes are fetched on demand, never bulk-copied. */
export interface InboundAttachmentRef {
  providerAttachmentId: string | null;
  filename: string;
  contentType: string | null;
  sizeBytes: number | null;
  /** "inline" (part of the body) or "attachment" (a document). */
  contentDisposition: string | null;
}

/**
 * An inbound email in PulsePay's internal support format.
 *
 * This is the whole point of the abstraction: past this type, nothing downstream
 * can tell which provider delivered the mail. `support/inboundEmail.ts` consumes
 * only this shape.
 */
export interface NormalizedInboundEmail {
  /**
   * The provider's unique id for this delivery attempt. MUST be stable across
   * provider retries — it is the idempotency key, so an unstable value would
   * duplicate a customer's reply on every retry.
   */
  providerEventId: string;
  /** RFC-5322 Message-ID of the email itself, for threading. */
  providerMessageId: string | null;
  /** The provider's id for the stored email, used to fetch attachments later. */
  providerEmailId: string | null;
  from: { email: string; name: string | null };
  to: string[];
  subject: string;
  /** Body as plain text, with the quoted reply trail already removed. */
  text: string;
  /** Body before quote-stripping. Retained so nothing is silently discarded. */
  fullText: string;
  /** Message-IDs this is a reply to, most specific first. */
  inReplyTo: string[];
  attachments: InboundAttachmentRef[];
  receivedAt: Date;
  provider: string;
}

export interface EmailProviderCapabilities {
  /** Can carry files on an outbound send. */
  readonly outboundAttachments: boolean;
  /** Can receive inbound email and deliver it to a webhook. */
  readonly inboundEmail: boolean;
  /** Exposes inbound attachment metadata. */
  readonly inboundAttachments: boolean;
  /** Honours In-Reply-To / References on send. */
  readonly threadingHeaders: boolean;
}

export interface EmailProvider {
  /** URL slug and the value of EMAIL_PROVIDER that selects it. */
  readonly name: string;

  /** True when send credentials are present. */
  readonly enabled: boolean;

  /** True when inbound webhook verification is configured. Independent of `enabled`. */
  readonly inboundEnabled: boolean;

  readonly capabilities: EmailProviderCapabilities;

  /**
   * Send one email.
   *
   * MUST NOT throw, ever. Every caller in PulsePay treats email as best-effort —
   * a notification failure must never roll back a ticket update or a wallet
   * credit. Failures are returned as `ok: false`.
   */
  send(message: OutboundEmail): Promise<SendResult>;

  /**
   * Prove the request genuinely came from the provider.
   * MUST fail closed when the signing secret is unconfigured.
   */
  verifyInbound(ctx: InboundEmailContext): InboundVerification;

  /**
   * Read the provider's payload into PulsePay's format.
   *
   * Returns null when the event is recognised but is not an inbound email (a
   * delivery or bounce notification, say) — the pipeline acknowledges those and
   * does nothing.
   *
   * Async because some providers deliver only metadata in the webhook and require
   * a second call for the body. That is an implementation detail of the adapter
   * and must not leak into the support layer.
   */
  parseInbound(ctx: InboundEmailContext): Promise<NormalizedInboundEmail | null>;

  /**
   * Fetch the bytes of one inbound attachment, on demand.
   * Returns null when unavailable or unsupported.
   */
  fetchInboundAttachment(ref: {
    providerEmailId: string;
    providerAttachmentId: string;
  }): Promise<{ content: Buffer; contentType: string | null } | null>;

  /** The exact response body the provider expects. */
  ack(): Record<string, unknown>;
}

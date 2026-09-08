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
  /**
   * Copied recipients. Empty when there were none OR when the provider does not report them — the two
   * are deliberately not distinguished, because no provider offers a way to tell them apart and
   * inventing a flag would imply knowledge we do not have.
   */
  cc?: string[];
  subject: string;
  /** Body as plain text, with the quoted reply trail already removed. */
  text: string;
  /** Body before quote-stripping. Retained so nothing is silently discarded. */
  fullText: string;
  /**
   * The HTML body, when the message had one and the provider exposes it.
   *
   * `null` means there was none. NEVER a placeholder: the inbound log renders this, and a string like
   * "(could not parse)" is indistinguishable from a customer who typed those words.
   */
  html?: string | null;
  /** Message-IDs this is a reply to, most specific first. */
  inReplyTo: string[];
  /**
   * The full `References` header, verbatim — space-separated Message-IDs, oldest first.
   *
   * Kept as raw text rather than an array because the ORDER carries meaning (it is the thread's
   * ancestry) and because storing it verbatim lets a threading rule be revised later against the
   * original evidence rather than against an earlier parse of it.
   *
   * Distinct from `inReplyTo` and both are needed: `In-Reply-To` names the immediate parent, which a
   * mail client may omit or set to a message we never sent, while `References` carries the whole chain
   * and survives a client that rewrites the parent.
   */
  references?: string | null;
  attachments: InboundAttachmentRef[];
  receivedAt: Date;
  provider: string;
}

/**
 * A delivery notification: what the provider says happened to a message we sent.
 *
 * ── WHY THIS IS SEPARATE FROM NormalizedInboundEmail ─────────────────────────
 *
 * They arrive on the same kind of webhook and they are completely different things. An inbound email
 * is a message FROM a customer that belongs in the ticket system. A delivery event is telemetry ABOUT
 * a message we sent, and its consequence is a suppression or a counter — never a ticket.
 *
 * They were originally the same code path, and the result was that every bounce and complaint was
 * dropped on the floor (`if (type !== "email.received") return null`). That is why
 * `email_suppressions` did not exist: nothing was listening for the events that create one.
 */
export interface NormalizedDeliveryEvent {
  /**
   * The provider's id for this event. Used as the idempotency key, so a redelivered webhook does not
   * append a second identical event and inflate an open count. Null when the provider supplies none.
   */
  providerEventId: string | null;
  type: "delivered" | "bounce" | "complaint" | "open" | "click";
  /** The recipient the event is about, NOT the sender. */
  email: string;
  /** Ties the event back to `email_sends.provider_message_id`. */
  providerMessageId: string | null;
  /** SMTP diagnostic, complaint feedback type, clicked URL. Never rendered as HTML. */
  detail: string | null;
  /**
   * Whether a bounce is PERMANENT. Only meaningful when `type` is "bounce".
   *
   * ── THIS DISTINCTION IS LOAD BEARING ────────────────────────────────────────
   *
   * Only a permanent (hard) bounce may suppress an address. A transient bounce — a full mailbox, a
   * greylisting, a provider having a bad afternoon — must NOT, because suppression is effectively
   * permanent from the customer's side: they would stop receiving password resets and debit alerts
   * because their inbox was briefly full, and nothing would tell them why.
   *
   * Undefined means the provider did not say. Treated as NOT permanent, because guessing wrong in
   * that direction costs one retry, and guessing wrong in the other direction silently cuts a
   * customer off from their own account.
   */
  bounceIsPermanent?: boolean;
  occurredAt: Date;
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
  /**
   * Can report delivery, bounce and complaint events to a webhook.
   *
   * Independent of `inboundEmail`, and the two genuinely differ: SES reports delivery events through
   * SNS while its inbound mail needs a receipt-rule integration this build does not have. Reporting
   * them as one capability would either claim an inbound path that drops customer replies, or refuse
   * the bounce notifications that are the only source of suppressions.
   */
  readonly deliveryEvents: boolean;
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
   * Prove a DELIVERY-EVENT request genuinely came from the provider.
   *
   * Separate from `verifyInbound` because the two can use different schemes on the same provider —
   * Resend signs both with Svix, but SES delivery events arrive through SNS with an RSA signature over
   * a canonical string, which has nothing to do with how its mail would arrive. Sharing one method
   * would force one of them to be verified by the wrong algorithm.
   *
   * MUST fail closed when the signing configuration is absent.
   */
  verifyEvents(ctx: InboundEmailContext): Promise<InboundVerification>;

  /**
   * Read a delivery-event payload into PulsePay's shape.
   *
   * Returns an empty array when the request is recognised but carries no delivery events — an inbound
   * email arriving on the wrong endpoint, or a subscription handshake. Never throws; a malformed
   * payload is an empty array, because the caller has already acknowledged the signature and a throw
   * would turn our parse bug into a provider retry storm.
   */
  parseDeliveryEvents(ctx: InboundEmailContext): Promise<NormalizedDeliveryEvent[]>;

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

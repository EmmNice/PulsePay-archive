export interface OutboundAttachment {
  filename: string;
  content: Buffer;
  contentType?: string;
}

export interface OutboundEmail {
  to: string;
  subject: string;
  html: string;
  from?: string;
  text?: string;
  replyTo?: string;
  headers?: Record<string, string>;
  attachments?: OutboundAttachment[];
}

export type SendSkipReason =
  | "not_configured"
  | "no_recipient"
  | "unsupported_provider"
  | "sandbox_blocked";

export interface SendResult {
  ok: boolean;
  providerMessageId: string | null;
  provider: string;
  skipped?: SendSkipReason;
  error?: string;
}

export interface InboundEmailContext {
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, any>;
  rawBody?: Buffer | string;
  query: Record<string, any>;
}

export interface InboundVerification {
  valid: boolean;
  reason?: string;
}

export interface InboundAttachmentRef {
  providerAttachmentId: string | null;
  filename: string;
  contentType: string | null;
  sizeBytes: number | null;
  contentDisposition: string | null;
}

export interface NormalizedInboundEmail {
  providerEventId: string;
  providerMessageId: string | null;
  providerEmailId: string | null;
  from: { email: string; name: string | null };
  to: string[];
  cc?: string[];
  subject: string;
  text: string;
  fullText: string;
  html?: string | null;
  inReplyTo: string[];
  references?: string | null;
  attachments: InboundAttachmentRef[];
  receivedAt: Date;
  provider: string;
}

export interface NormalizedDeliveryEvent {
  providerEventId: string | null;
  type: "delivered" | "bounce" | "complaint" | "open" | "click";
  email: string;
  providerMessageId: string | null;
  detail: string | null;
  bounceIsPermanent?: boolean;
  occurredAt: Date;
}

export interface EmailProviderCapabilities {
  readonly outboundAttachments: boolean;
  readonly inboundEmail: boolean;
  readonly inboundAttachments: boolean;
  readonly threadingHeaders: boolean;
  readonly deliveryEvents: boolean;
}

export interface EmailProvider {
  readonly name: string;

  readonly enabled: boolean;

  readonly inboundEnabled: boolean;

  readonly capabilities: EmailProviderCapabilities;

  send(message: OutboundEmail): Promise<SendResult>;

  verifyInbound(ctx: InboundEmailContext): InboundVerification;

  parseInbound(ctx: InboundEmailContext): Promise<NormalizedInboundEmail | null>;

  verifyEvents(ctx: InboundEmailContext): Promise<InboundVerification>;

  parseDeliveryEvents(ctx: InboundEmailContext): Promise<NormalizedDeliveryEvent[]>;

  fetchInboundAttachment(ref: {
    providerEmailId: string;
    providerAttachmentId: string;
  }): Promise<{ content: Buffer; contentType: string | null } | null>;

  ack(): Record<string, unknown>;
}

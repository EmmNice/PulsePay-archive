import { emailConfig } from "../config.js";
import { recordProviderFailure } from "../../providerDiag.js";
import { verifySnsMessage } from "../snsSignature.js";

import type {
  EmailProvider,
  EmailProviderCapabilities,
  InboundEmailContext,
  InboundVerification,
  NormalizedDeliveryEvent,
  NormalizedInboundEmail,
  OutboundEmail,
  SendResult,
} from "../types.js";

type SesClientLike = {
  send(command: unknown): Promise<any>;
  destroy?: () => void;
};

interface SesModule {
  SESv2Client: new (config: Record<string, unknown>) => SesClientLike;
  SendEmailCommand: new (input: Record<string, unknown>) => unknown;
}

let cachedModule: SesModule | null = null;
let cachedClient: SesClientLike | null = null;
let cachedSignature = "";

async function loadSes(): Promise<SesModule> {
  if (cachedModule) return cachedModule;
  const mod = (await import("@aws-sdk/client-sesv2")) as unknown as SesModule;
  cachedModule = mod;
  return mod;
}

function signature(): string {
  const s = emailConfig.ses;
  return [s.region, s.accessKeyId, s.configurationSet, s.credentialsExplicit].join("|");
}

async function client(): Promise<SesClientLike> {
  const sig = signature();
  if (cachedClient && cachedSignature === sig) return cachedClient;

  const { SESv2Client } = await loadSes();
  const s = emailConfig.ses;

  const config: Record<string, unknown> = { region: s.region };
  if (s.credentialsExplicit) {
    config.credentials = {
      accessKeyId: s.accessKeyId!,
      secretAccessKey: s.secretAccessKey!,
      ...(s.sessionToken ? { sessionToken: s.sessionToken } : {}),
    };
  }

  cachedClient?.destroy?.();
  cachedClient = new SESv2Client(config);
  cachedSignature = sig;
  return cachedClient;
}

export function resetSesClient(): void {
  cachedClient?.destroy?.();
  cachedClient = null;
  cachedSignature = "";
}

export function __setSesModuleForTests(mod: SesModule | null): void {
  cachedModule = mod;
  resetSesClient();
}

function headerSafe(value: string): string {
  return String(value ?? "").replace(/[\r\n]+/g, " ").trim();
}

function encodeHeaderValue(value: string): string {
  const safe = headerSafe(value);
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7E]*$/.test(safe)) return safe;
  return `=?UTF-8?B?${Buffer.from(safe, "utf8").toString("base64")}?=`;
}

function boundary(): string {
  return `----=_PulsePay_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

export function buildRawMessage(message: OutboundEmail, from: string): string {
  const alt = boundary();
  const headers: string[] = [
    `From: ${headerSafe(from)}`,
    `To: ${headerSafe(message.to)}`,
    `Subject: ${encodeHeaderValue(message.subject)}`,
    "MIME-Version: 1.0",
  ];

  if (message.replyTo) headers.push(`Reply-To: ${headerSafe(message.replyTo)}`);

  const RESERVED = new Set(["from", "to", "subject", "mime-version", "content-type"]);
  for (const [key, value] of Object.entries(message.headers ?? {})) {
    if (RESERVED.has(key.toLowerCase())) continue;
    headers.push(`${headerSafe(key)}: ${headerSafe(value)}`);
  }

  headers.push(`Content-Type: multipart/alternative; boundary="${alt}"`);

  const textPart = [
    `--${alt}`,
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from(message.text ?? stripHtml(message.html), "utf8").toString("base64"),
  ].join("\r\n");

  const htmlPart = [
    `--${alt}`,
    'Content-Type: text/html; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from(message.html, "utf8").toString("base64"),
  ].join("\r\n");

  return [
    headers.join("\r\n"),
    "",
    textPart,
    htmlPart,
    `--${alt}--`,
    "",
  ].join("\r\n");
}

function stripHtml(html: string): string {
  return String(html ?? "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const CAPABILITIES: EmailProviderCapabilities = {
  outboundAttachments: false,
  inboundEmail: false,
  inboundAttachments: false,
  threadingHeaders: true,
  deliveryEvents: true,
};

export class SesProvider implements EmailProvider {
  readonly name = "ses";

  get enabled(): boolean {
    return emailConfig.ses.configured;
  }

  get inboundEnabled(): boolean {
    return false;
  }

  readonly capabilities = CAPABILITIES;

  async send(message: OutboundEmail): Promise<SendResult> {
    if (!emailConfig.ses.configured) {
      return {
        ok: false,
        providerMessageId: null,
        provider: this.name,
        skipped: "not_configured",
        error: "SES_REGION (or AWS_REGION) is not set, so SES cannot be used.",
      };
    }
    if (!message.to?.trim()) {
      return {
        ok: false,
        providerMessageId: null,
        provider: this.name,
        skipped: "no_recipient",
      };
    }

    const from = message.from ?? emailConfig.from;

    try {
      const { SendEmailCommand } = await loadSes();
      const ses = await client();

      const raw = buildRawMessage(message, from);
      const result = await ses.send(
        new SendEmailCommand({
          Content: { Raw: { Data: Buffer.from(raw, "utf8") } },
          ...(emailConfig.ses.configurationSet
            ? { ConfigurationSetName: emailConfig.ses.configurationSet }
            : {}),
        }),
      );

      return {
        ok: true,
        providerMessageId: result?.MessageId ?? null,
        provider: this.name,
      };
    } catch (err: any) {
      const name = err?.name ?? err?.Code ?? "SendFailed";
      const detail = err?.message ? String(err.message).slice(0, 200) : "no detail";
      recordProviderFailure("ses", "sendEmail", err);
      return {
        ok: false,
        providerMessageId: null,
        provider: this.name,
        error: `${name}: ${detail}`,
      };
    }
  }

  verifyInbound(_ctx: InboundEmailContext): InboundVerification {
    return {
      valid: false,
      reason:
        "SES does not deliver inbound email to this webhook. Inbound requires a receipt-rule integration; use EMAIL_PROVIDER=resend for inbound support tickets.",
    };
  }

  async parseInbound(_ctx: InboundEmailContext): Promise<NormalizedInboundEmail | null> {
    return null;
  }

  async verifyEvents(ctx: InboundEmailContext): Promise<InboundVerification> {
    const body = ctx.body ?? {};
    const verdict = await verifySnsMessage(body, emailConfig.ses.snsTopicArn);
    return verdict.valid ? { valid: true } : { valid: false, reason: verdict.reason };
  }

  async parseDeliveryEvents(ctx: InboundEmailContext): Promise<NormalizedDeliveryEvent[]> {
    const envelope = ctx.body ?? {};
    if (String(envelope.Type ?? "") !== "Notification") return [];

    let ses: Record<string, any>;
    try {
      ses = typeof envelope.Message === "string" ? JSON.parse(envelope.Message) : envelope.Message;
    } catch {
      return [];
    }
    if (!ses || typeof ses !== "object") return [];

    const notificationType = String(ses.notificationType ?? ses.eventType ?? "");
    const providerMessageId = ses.mail?.messageId ? String(ses.mail.messageId) : null;
    const snsMessageId = envelope.MessageId ? String(envelope.MessageId) : null;
    const occurredAt = new Date(String(ses.mail?.timestamp ?? envelope.Timestamp ?? Date.now()));

    const events: NormalizedDeliveryEvent[] = [];
    const eventId = (suffix: string) => (snsMessageId ? `sns:${snsMessageId}:${suffix}` : null);

    if (notificationType === "Bounce") {
      const bounceType = String(ses.bounce?.bounceType ?? "");
      const bounceSubType = String(ses.bounce?.bounceSubType ?? "");
      const permanent = bounceType === "Permanent";
      for (const recipient of ses.bounce?.bouncedRecipients ?? []) {
        const address = String(recipient?.emailAddress ?? "");
        if (!address) continue;
        events.push({
          providerEventId: eventId(`bounce:${address}`),
          type: "bounce",
          email: address,
          providerMessageId,
          detail:
            `${bounceType}/${bounceSubType}` +
            (recipient?.diagnosticCode ? ` — ${String(recipient.diagnosticCode).slice(0, 300)}` : ""),
          bounceIsPermanent: permanent,
          occurredAt,
        });
      }
      return events;
    }

    if (notificationType === "Complaint") {
      const feedbackType = ses.complaint?.complaintFeedbackType
        ? String(ses.complaint.complaintFeedbackType)
        : "unspecified";
      for (const recipient of ses.complaint?.complainedRecipients ?? []) {
        const address = String(recipient?.emailAddress ?? "");
        if (!address) continue;
        events.push({
          providerEventId: eventId(`complaint:${address}`),
          type: "complaint",
          email: address,
          providerMessageId,
          detail: feedbackType,
          occurredAt,
        });
      }
      return events;
    }

    if (notificationType === "Delivery") {
      for (const address of ses.delivery?.recipients ?? []) {
        const email = String(address ?? "");
        if (!email) continue;
        events.push({
          providerEventId: eventId(`delivered:${email}`),
          type: "delivered",
          email,
          providerMessageId,
          detail: ses.delivery?.smtpResponse ? String(ses.delivery.smtpResponse).slice(0, 300) : null,
          occurredAt,
        });
      }
      return events;
    }

    if (notificationType === "Open" || notificationType === "Click") {
      const address = String(ses.mail?.destination?.[0] ?? "");
      if (!address) return [];
      const isOpen = notificationType === "Open";
      events.push({
        providerEventId: eventId(`${isOpen ? "open" : "click"}:${address}`),
        type: isOpen ? "open" : "click",
        email: address,
        providerMessageId,
        detail: isOpen ? null : ses.click?.link ? String(ses.click.link).slice(0, 500) : null,
        occurredAt,
      });
      return events;
    }

    return [];
  }

  async fetchInboundAttachment(): Promise<null> {
    return null;
  }

  ack(): Record<string, unknown> {
    return { received: true };
  }
}

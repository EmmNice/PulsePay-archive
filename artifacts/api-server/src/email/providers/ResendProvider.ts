import crypto from "crypto";

import { emailConfig } from "../config.js";
import { parseMessageIdList } from "../messageIds.js";
import { stripQuotedReply } from "../quoting.js";
import type {
  EmailProvider,
  EmailProviderCapabilities,
  InboundAttachmentRef,
  InboundEmailContext,
  InboundVerification,
  NormalizedDeliveryEvent,
  NormalizedInboundEmail,
  OutboundEmail,
  SendResult,
} from "../types.js";

/** Resend API calls. Without a signal, one stalled socket holds the outbox drain until its cron timeout. */
const RESEND_API_TIMEOUT_MS = 15_000;
/** Attachment downloads can be several MB, so they get longer. */
const RESEND_DOWNLOAD_TIMEOUT_MS = 30_000;

const SIGNATURE_TOLERANCE_SECONDS = 5 * 60;

const NAME = "resend";

function header(ctx: InboundEmailContext, key: string): string | undefined {
  const raw = ctx.headers[key];
  if (Array.isArray(raw)) return raw[0];
  return raw ?? undefined;
}

export function parseAddress(raw: string | null | undefined): { email: string; name: string | null } {
  const value = String(raw ?? "").trim();
  const angled = value.match(/^(.*?)<([^>]+)>$/);
  if (angled) {
    const name = angled[1].trim().replace(/^"|"$/g, "").trim();
    return { email: angled[2].trim().toLowerCase(), name: name || null };
  }
  return { email: value.toLowerCase(), name: null };
}

export { parseMessageIdList };

export class ResendProvider implements EmailProvider {
  readonly name = NAME;

  readonly capabilities: EmailProviderCapabilities = {
    outboundAttachments: true,
    inboundEmail: true,
    inboundAttachments: true,
    threadingHeaders: true,
    deliveryEvents: true,
  };

  get enabled(): boolean {
    return emailConfig.resend.configured;
  }

  get inboundEnabled(): boolean {
    return emailConfig.resend.inboundConfigured;
  }

  async send(message: OutboundEmail): Promise<SendResult> {
    const apiKey = emailConfig.resend.apiKey;
    if (!apiKey) {
      console.log(
        `[email:${NAME}] RESEND_API_KEY not set — skipping send to ${message.to} (subject: "${message.subject}")`,
      );
      return { ok: false, providerMessageId: null, provider: NAME, skipped: "not_configured" };
    }
    if (!message.to) {
      return { ok: false, providerMessageId: null, provider: NAME, skipped: "no_recipient" };
    }

    try {
      const res = await fetch(`${emailConfig.resend.baseUrl}/emails`, {
        method: "POST",
        signal: AbortSignal.timeout(RESEND_API_TIMEOUT_MS),
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          from: message.from ?? emailConfig.from,
          to: [message.to],
          subject: message.subject,
          html: message.html,
          ...(message.text ? { text: message.text } : {}),
          ...(message.replyTo ? { reply_to: message.replyTo } : {}),
          ...(message.headers && Object.keys(message.headers).length
            ? { headers: message.headers }
            : {}),
          ...(message.attachments?.length
            ? {
                attachments: message.attachments.map((a) => ({
                  filename: a.filename,
                  content: a.content.toString("base64"),
                  ...(a.contentType ? { content_type: a.contentType } : {}),
                })),
              }
            : {}),
        }),
      });

      if (!res.ok) {
        const body = await res.text().catch(() => "");
        const safe = `HTTP ${res.status}: ${body.slice(0, 500)}`;
        console.error(`[email:${NAME}] send failed — ${safe}`);
        return { ok: false, providerMessageId: null, provider: NAME, error: safe };
      }

      const json = (await res.json().catch(() => null)) as { id?: string } | null;
      console.log(`[email:${NAME}] sent "${message.subject}" → ${message.to}`);
      return { ok: true, providerMessageId: json?.id ?? null, provider: NAME };
    } catch (err: any) {
      const safe = err?.message ? String(err.message).slice(0, 300) : "unknown transport error";
      console.error(`[email:${NAME}] send threw — ${safe}`);
      return { ok: false, providerMessageId: null, provider: NAME, error: safe };
    }
  }

  verifyInbound(ctx: InboundEmailContext): InboundVerification {
    const secret = emailConfig.resend.webhookSecret;
    if (!secret) {
      console.warn(`[email:${NAME}] RESEND_WEBHOOK_SECRET not configured — rejecting inbound.`);
      return { valid: false, reason: "signing_secret_not_configured" };
    }

    const id = header(ctx, "svix-id");
    const timestamp = header(ctx, "svix-timestamp");
    const signature = header(ctx, "svix-signature");
    if (!id || !timestamp || !signature) {
      return { valid: false, reason: "missing_signature_headers" };
    }

    const sentAt = Number(timestamp);
    if (!Number.isFinite(sentAt)) return { valid: false, reason: "malformed_timestamp" };
    const skew = Math.abs(Math.floor(Date.now() / 1000) - sentAt);
    if (skew > SIGNATURE_TOLERANCE_SECONDS) {
      return { valid: false, reason: "timestamp_outside_tolerance" };
    }

    if (ctx.rawBody === undefined || ctx.rawBody === null) {
      return { valid: false, reason: "raw_body_unavailable" };
    }

    const payload = typeof ctx.rawBody === "string" ? ctx.rawBody : ctx.rawBody.toString("utf8");
    const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
    const expected = crypto
      .createHmac("sha256", key)
      .update(`${id}.${timestamp}.${payload}`)
      .digest("base64");

    for (const part of signature.split(" ")) {
      const [version, value] = part.split(",");
      if (version !== "v1" || !value) continue;
      if (timingSafeEqualBase64(expected, value)) return { valid: true };
    }
    return { valid: false, reason: "signature_mismatch" };
  }

  async parseInbound(ctx: InboundEmailContext): Promise<NormalizedInboundEmail | null> {
    const type = String(ctx.body?.type ?? "");
    if (type !== "email.received") return null;

    const data = (ctx.body?.data ?? {}) as Record<string, any>;
    const emailId = data.email_id ? String(data.email_id) : null;

    const providerEventId = header(ctx, "svix-id") ?? (emailId ? `email:${emailId}` : null);
    if (!providerEventId) return null;

    const detail = emailId ? await this.fetchReceivedEmail(emailId) : null;

    const fullText = pickText(detail);
    const headers = (detail?.headers ?? {}) as Record<string, any>;

    const fromRaw = headers.from ? String(headers.from) : String(data.from ?? "");
    const messageId = data.message_id
      ? String(data.message_id)
      : headers["message-id"]
        ? String(headers["message-id"])
        : null;

    const attachments: InboundAttachmentRef[] = Array.isArray(data.attachments)
      ? data.attachments.map((a: any) => ({
          providerAttachmentId: a?.id ? String(a.id) : null,
          filename: String(a?.filename ?? "attachment"),
          contentType: a?.content_type ? String(a.content_type) : null,
          sizeBytes: Number.isFinite(Number(a?.size)) ? Number(a.size) : null,
          contentDisposition: a?.content_disposition ? String(a.content_disposition) : null,
        }))
      : [];

    return {
      providerEventId,
      providerMessageId: messageId,
      providerEmailId: emailId,
      from: parseAddress(fromRaw),
      to: toStringArray(data.to),
      cc: toStringArray(data.cc ?? headers.cc),
      subject: String(data.subject ?? headers.subject ?? "(no subject)"),
      text: stripQuotedReply(fullText),
      fullText,
      html: detail?.html ? String(detail.html) : null,
      inReplyTo: parseMessageIdList(headers["in-reply-to"]),
      references: headers.references ? String(headers.references) : null,
      attachments,
      receivedAt: parseDate(ctx.body?.created_at ?? data.created_at),
      provider: NAME,
    };
  }

  private async fetchReceivedEmail(emailId: string): Promise<Record<string, any> | null> {
    const apiKey = emailConfig.resend.apiKey;
    if (!apiKey) {
      console.warn(`[email:${NAME}] cannot fetch inbound body — RESEND_API_KEY not set.`);
      return null;
    }
    try {
      const res = await fetch(
        `${emailConfig.resend.baseUrl}/emails/receiving/${encodeURIComponent(emailId)}`,
        { headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(RESEND_API_TIMEOUT_MS) },
      );
      if (!res.ok) {
        console.error(`[email:${NAME}] inbound body fetch failed — HTTP ${res.status}`);
        return null;
      }
      return (await res.json()) as Record<string, any>;
    } catch (err: any) {
      console.error(`[email:${NAME}] inbound body fetch threw — ${err?.message ?? "unknown"}`);
      return null;
    }
  }

  async fetchInboundAttachment(ref: {
    providerEmailId: string;
    providerAttachmentId: string;
  }): Promise<{ content: Buffer; contentType: string | null } | null> {
    const apiKey = emailConfig.resend.apiKey;
    if (!apiKey) return null;
    try {
      const meta = await fetch(
        `${emailConfig.resend.baseUrl}/emails/receiving/${encodeURIComponent(
          ref.providerEmailId,
        )}/attachments/${encodeURIComponent(ref.providerAttachmentId)}`,
        { headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(RESEND_API_TIMEOUT_MS) },
      );
      if (!meta.ok) {
        console.error(`[email:${NAME}] attachment metadata failed — HTTP ${meta.status}`);
        return null;
      }
      const json = (await meta.json()) as { download_url?: string; content_type?: string };
      if (!json?.download_url) return null;

      const file = await fetch(json.download_url, { signal: AbortSignal.timeout(RESEND_DOWNLOAD_TIMEOUT_MS) });
      if (!file.ok) {
        console.error(`[email:${NAME}] attachment download failed — HTTP ${file.status}`);
        return null;
      }
      return {
        content: Buffer.from(await file.arrayBuffer()),
        contentType: json.content_type ?? null,
      };
    } catch (err: any) {
      console.error(`[email:${NAME}] attachment fetch threw — ${err?.message ?? "unknown"}`);
      return null;
    }
  }

  async verifyEvents(ctx: InboundEmailContext): Promise<InboundVerification> {
    return this.verifyInbound(ctx);
  }

  async parseDeliveryEvents(ctx: InboundEmailContext): Promise<NormalizedDeliveryEvent[]> {
    const type = String(ctx.body?.type ?? "");
    const data = (ctx.body?.data ?? {}) as Record<string, any>;

    const svixId = header(ctx, "svix-id");
    const providerMessageId = data.email_id ? String(data.email_id) : null;
    const occurredAt = new Date(String(ctx.body?.created_at ?? data.created_at ?? Date.now()));

    const recipients: string[] = Array.isArray(data.to)
      ? data.to.map((t: any) => String(t)).filter(Boolean)
      : data.to
        ? [String(data.to)]
        : [];
    if (recipients.length === 0) return [];

    const build = (
      kind: NormalizedDeliveryEvent["type"],
      detail: string | null,
      bounceIsPermanent?: boolean,
    ): NormalizedDeliveryEvent[] =>
      recipients.map((email) => ({
        providerEventId: svixId ? `${svixId}:${email}` : null,
        type: kind,
        email,
        providerMessageId,
        detail,
        ...(bounceIsPermanent === undefined ? {} : { bounceIsPermanent }),
        occurredAt,
      }));

    switch (type) {
      case "email.delivered":
        return build("delivered", null);
      case "email.bounced": {
        const bounceType = String(data.bounce?.type ?? data.bounce_type ?? "");
        const subType = String(data.bounce?.subType ?? "");
        return build(
          "bounce",
          `${bounceType || "unknown"}${subType ? `/${subType}` : ""}` +
            (data.bounce?.message ? ` — ${String(data.bounce.message).slice(0, 300)}` : ""),
          bounceType === "Permanent",
        );
      }
      case "email.complained":
        return build("complaint", data.complaint?.type ? String(data.complaint.type) : "unspecified");
      case "email.opened":
        return build("open", null);
      case "email.clicked":
        return build("click", data.click?.link ? String(data.click.link).slice(0, 500) : null);
      default:
        return [];
    }
  }

  ack(): Record<string, unknown> {
    return { received: true };
  }
}

function timingSafeEqualBase64(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "base64");
  const bufB = Buffer.from(b, "base64");
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function pickText(detail: Record<string, any> | null): string {
  if (!detail) return "";
  const text = detail.text ?? detail.plain ?? null;
  if (typeof text === "string" && text.trim()) return text;
  const html = detail.html;
  if (typeof html === "string" && html.trim()) {
    return html
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/p>/gi, "\n\n")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'")
      .replace(/[ \t]+/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }
  return "";
}

function toStringArray(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map((r) => String(r).toLowerCase());
  if (typeof raw === "string" && raw.trim()) return [raw.toLowerCase()];
  return [];
}

function parseDate(raw: unknown): Date {
  const d = new Date(String(raw ?? ""));
  return Number.isNaN(d.getTime()) ? new Date() : d;
}

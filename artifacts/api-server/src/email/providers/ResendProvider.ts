/**
 * Resend adapter — the ONLY file in PulsePay that knows Resend exists.
 * ─────────────────────────────────────────────────────────────────────────────
 * Everything vendor-specific lives behind `EmailProvider`: the api.resend.com
 * host, the `reply_to` snake-case field name, base64 attachment encoding, the
 * Svix signature scheme, the `email.received` event name, and the fact that
 * Resend's inbound webhook does not include the message body.
 *
 * VERIFIED AGAINST RESEND'S PUBLISHED DOCUMENTATION. Nothing here is guessed:
 *
 *   - POST /emails                                   (send)
 *   - GET  /emails/receiving/:id                     (body — see below)
 *   - GET  /emails/receiving/:id/attachments         (attachment metadata + url)
 *   - webhook event `email.received`, payload
 *     { type, created_at, data: { email_id, from, to, cc, bcc, received_for,
 *                                 message_id, subject, attachments[] } }
 *   - Svix signing: headers svix-id / svix-timestamp / svix-signature,
 *     secret `whsec_<base64>`, HMAC-SHA256 over `<id>.<timestamp>.<body>`
 *
 * THE BODY IS NOT IN THE WEBHOOK. Resend's `email.received` payload carries
 * headers and attachment *metadata* only — no text, no html. The body is a second
 * call to GET /emails/receiving/:id. That is a genuine property of their API, and
 * it is handled here rather than in the support layer, which must never learn that
 * receiving an email took two HTTP requests.
 *
 * ATTACHMENT BYTES ARE NOT IN THE WEBHOOK EITHER, by their explicit design (it
 * keeps large files out of serverless request bodies). The metadata is stored and
 * the content is fetched on demand through `fetchInboundAttachment`.
 */

import crypto from "crypto";

import { emailConfig } from "../config.js";
import { stripQuotedReply } from "../quoting.js";
import type {
  EmailProvider,
  EmailProviderCapabilities,
  InboundAttachmentRef,
  InboundEmailContext,
  InboundVerification,
  NormalizedInboundEmail,
  OutboundEmail,
  SendResult,
} from "../types.js";

/** Svix rejects timestamps outside five minutes to bound replay attacks. */
const SIGNATURE_TOLERANCE_SECONDS = 5 * 60;

const NAME = "resend";

function header(ctx: InboundEmailContext, key: string): string | undefined {
  const raw = ctx.headers[key];
  if (Array.isArray(raw)) return raw[0];
  return raw ?? undefined;
}

/** `Acme <a@b.com>` → { name: "Acme", email: "a@b.com" }. Bare address → name null. */
export function parseAddress(raw: string | null | undefined): { email: string; name: string | null } {
  const value = String(raw ?? "").trim();
  const angled = value.match(/^(.*?)<([^>]+)>$/);
  if (angled) {
    const name = angled[1].trim().replace(/^"|"$/g, "").trim();
    return { email: angled[2].trim().toLowerCase(), name: name || null };
  }
  return { email: value.toLowerCase(), name: null };
}

/** `<a@b> <c@d>` → ["<a@b>", "<c@d>"]. Message-IDs keep their angle brackets. */
export function parseMessageIdList(raw: string | null | undefined): string[] {
  const value = String(raw ?? "").trim();
  if (!value) return [];
  const matches = value.match(/<[^>]+>/g);
  if (matches) return matches.map((m) => m.trim());
  // Some senders omit the brackets. Accept a bare token rather than lose the thread.
  return value.split(/[\s,]+/).filter(Boolean);
}

export class ResendProvider implements EmailProvider {
  readonly name = NAME;

  readonly capabilities: EmailProviderCapabilities = {
    outboundAttachments: true,
    inboundEmail: true,
    inboundAttachments: true,
    threadingHeaders: true,
  };

  get enabled(): boolean {
    return emailConfig.resend.configured;
  }

  get inboundEnabled(): boolean {
    return emailConfig.resend.inboundConfigured;
  }

  // ── Outbound ──────────────────────────────────────────────────────────────

  async send(message: OutboundEmail): Promise<SendResult> {
    const apiKey = emailConfig.resend.apiKey;
    if (!apiKey) {
      // Same observable behaviour as before this refactor: log and carry on. Email
      // is best-effort everywhere in PulsePay and must never break a transaction.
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
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          // `sendEmail` fills this in for every message that goes through it. The
          // fallback covers a direct adapter call, which only tests make.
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
        // Body is included because Resend's validation errors are the only way to
        // learn that, say, the domain is unverified. It is a response body, not a
        // request body, so it cannot contain our API key.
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

  // ── Inbound: signature ────────────────────────────────────────────────────

  /**
   * Verify the Svix signature Resend puts on every webhook.
   *
   * Scheme: HMAC-SHA256 over `<svix-id>.<svix-timestamp>.<raw body>`, base64,
   * compared against one or more space-delimited `v1,<sig>` entries. The secret is
   * `whsec_<base64>` and the HMAC key is the DECODED bytes after that prefix —
   * signing with the literal string instead is the classic implementation bug and
   * silently rejects every genuine request.
   *
   * Fails closed. An unset secret rejects everything, because the alternative is
   * an unauthenticated route that writes into the ticket system.
   */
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
      // Re-serialising parsed JSON changes key order and whitespace, so the digest
      // would never match. Refuse rather than compute a signature we know is wrong.
      return { valid: false, reason: "raw_body_unavailable" };
    }

    const payload = typeof ctx.rawBody === "string" ? ctx.rawBody : ctx.rawBody.toString("utf8");
    const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
    const expected = crypto
      .createHmac("sha256", key)
      .update(`${id}.${timestamp}.${payload}`)
      .digest("base64");

    // The header may carry several versioned signatures during secret rotation;
    // any one matching is a pass.
    for (const part of signature.split(" ")) {
      const [version, value] = part.split(",");
      if (version !== "v1" || !value) continue;
      if (timingSafeEqualBase64(expected, value)) return { valid: true };
    }
    return { valid: false, reason: "signature_mismatch" };
  }

  // ── Inbound: normalisation ────────────────────────────────────────────────

  async parseInbound(ctx: InboundEmailContext): Promise<NormalizedInboundEmail | null> {
    const type = String(ctx.body?.type ?? "");
    if (type !== "email.received") return null; // a delivery/bounce event — ack and drop

    const data = (ctx.body?.data ?? {}) as Record<string, any>;
    const emailId = data.email_id ? String(data.email_id) : null;

    /**
     * Idempotency key. `svix-id` is the delivery id and is documented as stable
     * across retries of the same message, which is exactly the semantics needed.
     * It is preferred over email_id so that a genuine second email is never
     * mistaken for a retry, with email_id as the fallback when the header is
     * absent.
     */
    const providerEventId = header(ctx, "svix-id") ?? (emailId ? `email:${emailId}` : null);
    if (!providerEventId) return null;

    // The webhook has no body text. Fetch it; degrade to an empty body rather than
    // dropping the customer's email on the floor if the fetch fails.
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
      subject: String(data.subject ?? headers.subject ?? "(no subject)"),
      text: stripQuotedReply(fullText),
      fullText,
      inReplyTo: [
        ...parseMessageIdList(headers["in-reply-to"]),
        ...parseMessageIdList(headers.references),
      ],
      attachments,
      receivedAt: parseDate(ctx.body?.created_at ?? data.created_at),
      provider: NAME,
    };
  }

  /** GET /emails/receiving/:id — the documented way to obtain the body. */
  private async fetchReceivedEmail(emailId: string): Promise<Record<string, any> | null> {
    const apiKey = emailConfig.resend.apiKey;
    if (!apiKey) {
      console.warn(`[email:${NAME}] cannot fetch inbound body — RESEND_API_KEY not set.`);
      return null;
    }
    try {
      const res = await fetch(
        `${emailConfig.resend.baseUrl}/emails/receiving/${encodeURIComponent(emailId)}`,
        { headers: { Authorization: `Bearer ${apiKey}` } },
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
      // Two hops by design: the signed download_url is short-lived (Resend
      // documents one hour), so it is requested fresh rather than stored.
      const meta = await fetch(
        `${emailConfig.resend.baseUrl}/emails/receiving/${encodeURIComponent(
          ref.providerEmailId,
        )}/attachments/${encodeURIComponent(ref.providerAttachmentId)}`,
        { headers: { Authorization: `Bearer ${apiKey}` } },
      );
      if (!meta.ok) {
        console.error(`[email:${NAME}] attachment metadata failed — HTTP ${meta.status}`);
        return null;
      }
      const json = (await meta.json()) as { download_url?: string; content_type?: string };
      if (!json?.download_url) return null;

      const file = await fetch(json.download_url);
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

  ack(): Record<string, unknown> {
    return { received: true };
  }
}

// ── helpers ─────────────────────────────────────────────────────────────────

function timingSafeEqualBase64(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "base64");
  const bufB = Buffer.from(b, "base64");
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Prefer the plain-text part. Falling back to a crude tag-strip of the HTML is
 * better than storing markup in a ticket thread an agent has to read.
 */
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

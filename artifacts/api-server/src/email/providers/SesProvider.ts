/**
 * Amazon SES adapter.
 * ─────────────────────────────────────────────────────────────────────────────
 * Implements `EmailProvider`, so nothing outside this file and the registry knows SES exists.
 * Selected with `EMAIL_PROVIDER=ses`.
 *
 * ## Why SendEmail with a Raw message, not the Simple shape
 *
 * SES v2's `Simple` content struct has no way to set arbitrary headers, and the campaign pipeline
 * requires `List-Unsubscribe` and `List-Unsubscribe-Post` on outbound mail — RFC 8058 one-click is
 * the whole reason a per-recipient token exists. `Raw` means composing MIME here, which is more code
 * but is the only shape that can carry the headers. `Simple` was tried first and cannot express them.
 *
 * ## Why the SDK is imported lazily
 *
 * `verify-bundle.mjs` boots the built bundle with no AWS variables set and fails the build on any
 * throw during startup, so a top-level `new SESv2Client({...})` that validated its region would break
 * every deploy. `@aws-sdk/*` is in build.mjs's `external` list, so this resolves from node_modules at
 * runtime. The same laziness is what lets tests set process.env per case. This mirrors `S3Adapter`.
 *
 * ## What this adapter does NOT do
 *
 * SES has no inbound-email webhook of its own shape — inbound mail arrives via SES receipt rules into
 * S3 or SNS, which is a different integration with different infrastructure. `capabilities.inboundEmail`
 * is therefore false and `parseInbound` returns null for everything except the SNS
 * bounce/complaint notifications it does understand. Reporting the capability honestly is the point:
 * `activeEmailProviderProblem` and the readiness endpoint both read it, so an operator switching to
 * SES is told that inbound support tickets need Resend or a receipt-rule integration, rather than
 * discovering it when a customer's reply disappears.
 */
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
/** The config the cached client was built from, so a change rebuilds it. */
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
  /*
   * Only pass credentials when BOTH halves were found. Passing `credentials: undefined` is not the
   * same as omitting the key for some SDK versions, and omitting it is what activates the default
   * chain — which is the path an IAM instance or task role needs. See `ses.credentialsExplicit`.
   */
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

/** Test seam — the client is cached per-process. */
export function resetSesClient(): void {
  cachedClient?.destroy?.();
  cachedClient = null;
  cachedSignature = "";
}

/** Test seam — allows a stub SDK without a network call. */
export function __setSesModuleForTests(mod: SesModule | null): void {
  cachedModule = mod;
  resetSesClient();
}

/**
 * Fold a header value onto one line and strip CR/LF.
 *
 * MIME headers are newline-delimited, so an unescaped newline in a subject or an address turns the
 * rest of the value into forged headers. `validateCampaign` already refuses a subject containing a
 * line break, but this is the layer that actually composes the message and it must not depend on a
 * caller having checked. Defence in depth is warranted specifically because the consequence is
 * header injection.
 */
function headerSafe(value: string): string {
  return String(value ?? "").replace(/[\r\n]+/g, " ").trim();
}

/**
 * Encode a header value that may contain non-ASCII, per RFC 2047.
 *
 * Subjects carry customer names and Naira signs. Sending raw UTF-8 in a header is not valid and
 * different mail clients guess differently, so a subject with a `₦` in it renders as mojibake for
 * some recipients and correctly for others — which looks like a font problem and is not.
 */
function encodeHeaderValue(value: string): string {
  const safe = headerSafe(value);
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7E]*$/.test(safe)) return safe;
  return `=?UTF-8?B?${Buffer.from(safe, "utf8").toString("base64")}?=`;
}

/** A MIME boundary that cannot collide with the content it delimits. */
function boundary(): string {
  return `----=_PulsePay_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * Compose the raw MIME message.
 *
 * Multipart/alternative with the text part FIRST and the HTML second, which is what the standard
 * requires: a client picks the LAST part it can render, so reversing them makes every HTML-capable
 * client show plain text.
 *
 * Bodies are base64-encoded rather than sent as 8-bit. A raw body risks a line longer than SMTP's
 * 998-character limit — which a long unbroken HTML string will exceed — and the failure is a message
 * the provider accepts and the recipient sees truncated or mangled.
 */
export function buildRawMessage(message: OutboundEmail, from: string): string {
  const alt = boundary();
  const headers: string[] = [
    `From: ${headerSafe(from)}`,
    `To: ${headerSafe(message.to)}`,
    `Subject: ${encodeHeaderValue(message.subject)}`,
    "MIME-Version: 1.0",
  ];

  if (message.replyTo) headers.push(`Reply-To: ${headerSafe(message.replyTo)}`);

  /*
   * Caller-supplied headers, last so they cannot be silently overridden by the ones above — but the
   * standard set is filtered out so a caller cannot replace `From` or `To` and send as somebody else.
   * `List-Unsubscribe`, `List-Unsubscribe-Post`, `In-Reply-To` and `References` all arrive this way.
   */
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

  /*
   * Text FIRST, HTML LAST. A client picks the last part it can render, so this order is what makes the
   * branded HTML the thing a recipient actually sees — reversing it silently downgrades every email to
   * the plain-text fallback. Verified by reversing it deliberately: the ordering test fails, which is
   * why that test asserts the sequence rather than merely that both parts exist.
   */
  return [
    headers.join("\r\n"),
    "",
    textPart,
    htmlPart,
    `--${alt}--`,
    "",
  ].join("\r\n");
}

/**
 * A plain-text fallback when the caller supplied none.
 *
 * Crude on purpose — it is a fallback, not a renderer. Every caller in PulsePay that cares about the
 * text part supplies one; this exists so a message never goes out with an empty text alternative,
 * which some spam filters score against.
 */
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
  /*
   * False, and honestly so. SES inbound is a receipt-rule integration writing to S3 or SNS, not a
   * webhook of this shape. Claiming it would make the readiness endpoint report a working inbound
   * path that silently drops every customer reply.
   */
  inboundEmail: false,
  inboundAttachments: false,
  threadingHeaders: true,
  /*
   * True — and independent of `inboundEmail` above. SES reports bounces and complaints through SNS,
   * which is exactly what creates a suppression, while its inbound MAIL needs a receipt-rule
   * integration this build does not have. One combined flag would either claim an inbound path that
   * drops customer replies, or refuse the notifications that are the only source of suppressions.
   */
  deliveryEvents: true,
};

export class SesProvider implements EmailProvider {
  readonly name = "ses";

  get enabled(): boolean {
    return emailConfig.ses.configured;
  }

  /**
   * Inbound in the support-ticket sense: false.
   *
   * SNS bounce/complaint notifications are a different thing and are handled by
   * `verifySnsNotification` / `parseSnsNotification` below, which the suppression route calls
   * directly. Conflating the two would report the support inbound path as working.
   */
  get inboundEnabled(): boolean {
    return false;
  }

  readonly capabilities = CAPABILITIES;

  /** Never throws. Every caller treats email as best-effort. */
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
          /*
           * Named so bounce and complaint events reach SNS and become suppressions. Omitted when
           * unset rather than sent as undefined — SES rejects an empty configuration-set name, and
           * the readiness endpoint reports the absence instead.
           */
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
      /*
       * The message is summarised, never echoed whole. An SDK error can carry the request it was
       * signing, and this string is logged and stored in `email_outbox.last_error`.
       */
      const name = err?.name ?? err?.Code ?? "SendFailed";
      const detail = err?.message ? String(err.message).slice(0, 200) : "no detail";
      /*
       * `recordProviderFailure` scrubs api keys, tokens and long digit runs from the message it
       * stores, which is why the raw error is handed to it rather than a pre-formatted string.
       */
      recordProviderFailure("ses", "sendEmail", err);
      return {
        ok: false,
        providerMessageId: null,
        provider: this.name,
        error: `${name}: ${detail}`,
      };
    }
  }

  /**
   * Fails closed. SES has no inbound webhook of this shape, so there is nothing to verify and
   * nothing may be accepted.
   *
   * Returning `valid: false` rather than throwing keeps the contract: the route logs a security
   * event and answers 401, which is the same handling a forged Resend signature gets.
   */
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

  /**
   * Verify an SNS delivery notification. Fails closed.
   *
   * The topic ARN is pinned as well as the signature, because a signature only proves AWS sent the
   * message and anyone with an AWS account can get AWS to sign something for them. Without the ARN
   * check, a forged bounce for a customer's address would verify — and a bounce suppresses that
   * address, so the forgery would stop the customer's password resets. See `snsSignature.ts`.
   */
  async verifyEvents(ctx: InboundEmailContext): Promise<InboundVerification> {
    const body = ctx.body ?? {};
    const verdict = await verifySnsMessage(body, emailConfig.ses.snsTopicArn);
    return verdict.valid ? { valid: true } : { valid: false, reason: verdict.reason };
  }

  /**
   * Read SES's bounce/complaint/delivery notification out of the SNS envelope.
   *
   * SNS wraps the SES payload as a JSON STRING in `Message`, so there are two parses. A
   * `SubscriptionConfirmation` carries no events and returns `[]` — the handshake is completed out of
   * band by an operator visiting `SubscribeURL`, deliberately not automatically: auto-confirming means
   * any topic that finds this endpoint can subscribe itself to it.
   */
  async parseDeliveryEvents(ctx: InboundEmailContext): Promise<NormalizedDeliveryEvent[]> {
    const envelope = ctx.body ?? {};
    if (String(envelope.Type ?? "") !== "Notification") return [];

    let ses: Record<string, any>;
    try {
      ses = typeof envelope.Message === "string" ? JSON.parse(envelope.Message) : envelope.Message;
    } catch {
      // A malformed payload is an empty array, never a throw. See the interface contract.
      return [];
    }
    if (!ses || typeof ses !== "object") return [];

    const notificationType = String(ses.notificationType ?? ses.eventType ?? "");
    const providerMessageId = ses.mail?.messageId ? String(ses.mail.messageId) : null;
    const snsMessageId = envelope.MessageId ? String(envelope.MessageId) : null;
    const occurredAt = new Date(String(ses.mail?.timestamp ?? envelope.Timestamp ?? Date.now()));

    /** One SNS notification can name several recipients, so each becomes its own event. */
    const events: NormalizedDeliveryEvent[] = [];
    const eventId = (suffix: string) => (snsMessageId ? `sns:${snsMessageId}:${suffix}` : null);

    if (notificationType === "Bounce") {
      const bounceType = String(ses.bounce?.bounceType ?? "");
      const bounceSubType = String(ses.bounce?.bounceSubType ?? "");
      /*
       * ONLY `Permanent` suppresses. `Transient` is a full mailbox or a greylisting, and suppressing on
       * it would cut a customer off from their own account because their inbox was briefly full.
       * `Undetermined` is treated as transient for the same reason — the cost of being wrong that way
       * is one retry; the cost of being wrong the other way is silent, permanent, and invisible to the
       * customer.
       */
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
      /*
       * Attributed to the message rather than to a named recipient: SES's open and click payloads do
       * not repeat the address, and inventing one from `mail.destination[0]` would attribute a
       * multi-recipient message's open to whichever address happened to be first.
       */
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

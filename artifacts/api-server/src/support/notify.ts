/**
 * Support case notifications.
 *
 * ## The gap this closes
 *
 * The support module sent NOTHING. No email, no push, no in-app notification, on
 * any event — case created, agent replied, information requested, resolved,
 * escalated. The customer's only way to find out anything had happened was to open
 * the case and let the page poll every 20 seconds.
 *
 * For a complaint about missing money that is not a minor omission. The customer
 * has no idea whether anyone has read it, so they file again, or phone, or post
 * publicly. Every bank sends an acknowledgement with a reference and a target time,
 * and then tells you when something changes.
 *
 * ## Design
 *
 * Best-effort and non-blocking, always. A notification failure must never roll
 * back a case update — losing the record of a customer's complaint because an SMTP
 * host was down would be far worse than a missed email. Everything is caught and
 * logged.
 *
 * Both channels are written: an in-app `notifications` row (which the bell icon
 * already reads) and an email. A public contact with no account gets email only,
 * because there is no inbox to write to.
 */

import { eq } from "drizzle-orm";
import { notifications, supportTicketMessages, users } from "@workspace/db";
import { db } from "../db";
import { sendEmail, EMAIL_BRAND } from "../email";
import { emailConfig } from "../email/config";
import { lastOutboundMessageId } from "./threading";
import { slaFor, customerSlaMessage } from "./sla";
import type { TicketStatus } from "./status";

export interface NotifiableTicket {
  id: number;
  reference: string;
  userId: string | null;
  subject: string;
  status: TicketStatus | string;
  priority: string | null;
  createdAt: Date | string;
  contactEmail?: string | null;
  contactName?: string | null;
  firstResponseDueAt?: Date | string | null;
  resolutionDueAt?: Date | string | null;
  firstRespondedAt?: Date | string | null;
}

/** Wrap support copy in the house email shell without importing the whole template set. */
function shell(title: string, bodyHtml: string, reference: string): string {
  return `
    <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:560px;margin:0 auto;color:#111827">
      <h2 style="font-size:18px;margin:0 0 12px">${title}</h2>
      ${bodyHtml}
      <div style="margin:20px 0;padding:12px 14px;background:#F3F4F6;border-radius:10px">
        <p style="margin:0;font-size:13px;color:#6B7280">Your reference</p>
        <p style="margin:2px 0 0;font-size:16px;font-weight:700;letter-spacing:0.5px">${reference}</p>
      </div>
      <p style="font-size:13px;color:#6B7280;margin:16px 0 0">
        You can follow this case any time at
        <a href="https://pulsepay.com.ng/support" style="color:${EMAIL_BRAND.coralInk}">pulsepay.com.ng/support</a>.
      </p>
      <p style="font-size:12px;color:#9CA3AF;margin:14px 0 0">
        PulsePay staff will never ask for your PIN, password or one-time codes.
      </p>
    </div>`;
}

async function recipient(ticket: NotifiableTicket): Promise<{ email: string | null; name: string }> {
  if (ticket.userId) {
    const [u] = await db
      .select({ email: users.email, firstName: users.firstName })
      .from(users)
      .where(eq(users.id, ticket.userId));
    return { email: u?.email ?? ticket.contactEmail ?? null, name: u?.firstName || "there" };
  }
  return { email: ticket.contactEmail ?? null, name: ticket.contactName || "there" };
}

/**
 * Write the in-app notification. Only for account holders — a public contact has
 * no inbox to write to.
 */
async function inApp(ticket: NotifiableTicket, title: string, body: string): Promise<void> {
  if (!ticket.userId) return;
  try {
    await db.insert(notifications).values({
      userId: ticket.userId,
      title,
      message: body,
      type: "support",
      isRead: false,
    } as any);
  } catch (e: any) {
    console.error(`[SupportNotify] in-app write failed for ${ticket.reference}:`, e?.message);
  }
}

/**
 * Send a support email and remember how the provider identified it.
 *
 * The stored `providerMessageId` is what lets an inbound reply be threaded onto
 * this case even when the customer has deleted the reference from the subject —
 * their mail client sets `In-Reply-To` to this value automatically.
 *
 * `replyTo` points at SUPPORT_EMAIL when one is configured, because that is the
 * mailbox the inbound webhook is fed from. Without it a customer's reply goes to
 * the transactional Reply-To — still a real mailbox, so the reply is not lost, but
 * not the address the inbound webhook parses into this case. The reference in the
 * subject remains the way back.
 *
 * `from` is set EXPLICITLY to the administrative identity, opting out of the
 * no-reply default that every other email in PulsePay now uses. This is the one
 * category of mail that is a conversation rather than a notification: a customer
 * answering an agent must be able to hit reply, and a thread headed
 * "no-reply@pulsepay.com.ng" tells them not to. Everything else — debit alerts,
 * KYC decisions, card events — is a statement of fact with nothing to answer, and
 * deliberately does not do this.
 */
async function email(ticket: NotifiableTicket, subject: string, html: string): Promise<void> {
  try {
    const to = await recipient(ticket);
    if (!to.email) return;

    const inReplyTo = await lastOutboundMessageId(ticket.id).catch(() => null);
    const result = await sendEmail({
      to: to.email,
      subject,
      html,
      from: emailConfig.from,
      ...(emailConfig.supportEmail ? { replyTo: emailConfig.supportEmail } : {}),
      ...(inReplyTo ? { headers: { "In-Reply-To": inReplyTo, References: inReplyTo } } : {}),
    });

    if (result.providerMessageId) {
      /*
       * Recorded as a `system` message rather than mutating an existing row: the
       * outbound notification is a real thing that happened to the case, and the
       * append-only shape of the thread is what makes the timeline trustworthy.
       * Marked internal so the customer does not see a duplicate of the email they
       * just received in their case view — the agent does, which is what an agent
       * needs when a customer says "I never got anything".
       */
      await db
        .insert(supportTicketMessages)
        .values({
          ticketId: ticket.id,
          authorType: "system",
          authorName: "PulsePay",
          body: `Email sent: ${subject}`,
          isInternalNote: true,
          channel: "email",
          providerMessageId: result.providerMessageId,
          emailProvider: result.provider,
        })
        .catch(() => {});
    }
  } catch (e: any) {
    console.error(`[SupportNotify] email failed for ${ticket.reference}:`, e?.message);
  }
}

/**
 * Acknowledge a new case.
 *
 * States the reference AND the response target, because "we'll get back to you"
 * with no timeframe is what makes people chase. The target quoted is the same
 * number the SLA is measured against — see support/sla.ts — so the promise and the
 * measurement cannot drift.
 */
/**
 * Subjects that are internal routing labels rather than a customer's description.
 *
 * The acknowledgement quotes the subject straight back — `We're looking into "..."`
 * — which is right when the subject is what the customer wrote, and wrong when it is
 * something the system generated for its own purposes. A customer once received
 * `We're looking into "Escalated from Fin"`: meaningless to them, and it put an
 * internal component name in their inbox.
 *
 * The real fix is that callers must not set internal subjects, and the escalation
 * path no longer does. This is the second layer: if one slips through, the email
 * degrades to a generic sentence rather than quoting it.
 */
const INTERNAL_SUBJECT_PATTERN = /^(?:escalated|forwarded|auto|system|internal|assistant)\b/i;

/**
 * A case was opened.
 *
 * ## In-app only. No email, and no promised reply time.
 *
 * Two emails used to land within seconds of each other — "we've received your report" and
 * "your case has been prioritised" — both quoting a target we do not control. PulsePay is
 * powered by a bank: a duplicate charge or a stuck credit is resolved on 9PSB's queue, not
 * ours. Promising four hours on somebody else's work manufactures a second complaint on top
 * of the one the customer arrived with.
 *
 * So the case section in the app is the single place a customer follows their case, and it is
 * always current. The one email that survives is the RESOLVED one — see `notifyResolved` —
 * because that is the only moment worth interrupting somebody for, and it is the only
 * statement we can make with certainty.
 */
export async function notifyTicketCreated(ticket: NotifiableTicket): Promise<void> {
  const title = "We've received your report";
  const subject = (ticket.subject ?? "").trim();
  const line =
    subject && !INTERNAL_SUBJECT_PATTERN.test(subject)
      ? `We're looking into "${subject}". You'll see every update here.`
      : "We're looking into your report. You'll see every update here.";

  await inApp(ticket, title, `${line} Reference ${ticket.reference}.`);
}


/** An agent has replied. */
export async function notifyAgentReply(ticket: NotifiableTicket, preview: string): Promise<void> {
  const title = "Our support team has replied";
  const trimmed = preview.length > 160 ? `${preview.slice(0, 160)}…` : preview;
  await inApp(ticket, title, `${ticket.reference}: ${trimmed}`);
  await email(
    ticket,
    `PulsePay — an update on your case (${ticket.reference})`,
    shell(
      title,
      `<p style="font-size:14px;line-height:1.6">Hi ${(await recipient(ticket)).name},</p>
       <p style="font-size:14px;line-height:1.6">We've replied to your case about "${ticket.subject}":</p>
       <blockquote style="margin:12px 0;padding:10px 14px;border-left:3px solid ${EMAIL_BRAND.coral};background:#F9FAFB;font-size:14px;line-height:1.6">${trimmed}</blockquote>`,
      ticket.reference,
    ),
  );
}

/**
 * We need something from the customer.
 *
 * Separated from a normal reply because the action is different: this case stops
 * progressing until they respond, and the notification has to say so.
 */
export async function notifyInformationRequested(ticket: NotifiableTicket, ask: string): Promise<void> {
  const title = "We need a bit more information";
  await inApp(ticket, title, `${ticket.reference}: we've asked you a question and can't continue until you reply.`);
  await email(
    ticket,
    `PulsePay — action needed on your case (${ticket.reference})`,
    shell(
      title,
      `<p style="font-size:14px;line-height:1.6">Hi ${(await recipient(ticket)).name},</p>
       <p style="font-size:14px;line-height:1.6">We can't move your case forward until we hear back from you:</p>
       <blockquote style="margin:12px 0;padding:10px 14px;border-left:3px solid #F59E0B;background:#FFFBEB;font-size:14px;line-height:1.6">${ask}</blockquote>`,
      ticket.reference,
    ),
  );
}

/**
 * Resolved.
 *
 * Says explicitly that they can push back, and — where money was returned — states
 * the amount. A resolution notice a customer cannot challenge is not a resolution,
 * it is an announcement.
 */
export async function notifyResolved(
  ticket: NotifiableTicket,
  resolution: string,
  refund?: { issued: boolean; amount?: number | null },
): Promise<void> {
  const title = "Your case has been resolved";
  await inApp(ticket, title, `${ticket.reference}: ${resolution.slice(0, 160)}`);

  const refundLine =
    refund?.issued && refund.amount
      ? `<p style="font-size:14px;line-height:1.6"><strong>₦${Number(refund.amount).toLocaleString("en-NG", { minimumFractionDigits: 2 })}</strong> has been returned to your wallet.</p>`
      : refund?.issued
        ? `<p style="font-size:14px;line-height:1.6">A refund has been issued to your wallet.</p>`
        : "";

  await email(
    ticket,
    `PulsePay — your case is resolved (${ticket.reference})`,
    shell(
      title,
      `<p style="font-size:14px;line-height:1.6">Hi ${(await recipient(ticket)).name},</p>
       <p style="font-size:14px;line-height:1.6">Here's what we found on "${ticket.subject}":</p>
       <blockquote style="margin:12px 0;padding:10px 14px;border-left:3px solid #10B981;background:#ECFDF5;font-size:14px;line-height:1.6">${resolution}</blockquote>
       ${refundLine}
       <p style="font-size:14px;line-height:1.6">If this isn't right, open the case and choose <strong>Still not resolved</strong> — it goes straight back to our team.</p>`,
      ticket.reference,
    ),
  );
}

/** Escalated to a specialist. */
/**
 * Escalated to a specialist. In-app only, for the same reason as `notifyTicketCreated`.
 *
 * This was the second of the two emails that arrived together, and it was the one quoting
 * "within 4 hours" — the promise the customer in the report was reading while their case sat
 * with the bank. Escalation is real and still recorded; it is simply not a reason to email
 * somebody a commitment we cannot honour.
 */
export async function notifyEscalated(ticket: NotifiableTicket): Promise<void> {
  const title = "Your case has been prioritised";
  const line = customerSlaMessage({ ...ticket, status: "ESCALATED" });
  await inApp(ticket, title, `${ticket.reference}: ${line}`);
}


/**
 * Alert the support leads that a case has missed its target.
 *
 * Deliberately internal. Telling the customer "we have breached our SLA" invites a
 * complaint about the complaint; what they get instead is the honest
 * customer-facing wording from `customerSlaMessage`, and someone senior gets told
 * to pick the case up.
 */
export async function alertSlaBreach(ticket: NotifiableTicket, kind: "first_response" | "resolution"): Promise<void> {
  const to = emailConfig.escalationEmail;
  if (!to) return;
  try {
    await sendEmail({
      to,
      subject: `[SLA BREACH] ${ticket.reference} — ${kind === "first_response" ? "no first response" : "not resolved"} in target`,
      html: `<p>Case <strong>${ticket.reference}</strong> (${ticket.priority ?? "normal"}) has missed its ${
        kind === "first_response" ? "first-response" : "resolution"
      } target.</p>
      <p>Subject: ${ticket.subject}</p>
      <p>Opened: ${new Date(ticket.createdAt).toISOString()}</p>
      <p><a href="https://pulsepay.com.ng/admin">Open the support queue</a></p>`,
    });
  } catch (e: any) {
    console.error(`[SupportNotify] SLA breach alert failed for ${ticket.reference}:`, e?.message);
  }
}

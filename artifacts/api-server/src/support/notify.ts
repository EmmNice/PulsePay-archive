import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { supportTicketMessages, users } from "@workspace/db";
import { notifyUser } from "../notifications/notifyUser.js";
import { db } from "../db";
import { sendEmail, EMAIL_BRAND } from "../email";
import {
  escapeHtml,
  headline,
  infoRow,
  infoTable,
  notice,
  paragraph,
  section,
  shell as emailShell,
} from "../email/components.js";
import { emailConfig } from "../email/config";
import { enqueueEmail } from "../email/outbox";
import { lastOutboundMessageId } from "./threading";
import { slaFor, customerCaseAgeMessage } from "./sla";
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
  contactPhone?: string | null;
  description?: string | null;
  category?: string | null;
  issueType?: string | null;
  source?: string | null;
  firstResponseDueAt?: Date | string | null;
  resolutionDueAt?: Date | string | null;
  firstRespondedAt?: Date | string | null;
}

function shell(title: string, bodyHtml: string, reference: string): string {
  return emailShell(
    section(
      headline(title) +
        bodyHtml +
        infoTable(infoRow("Your reference", reference, { mono: true })) +
        paragraph(
          `Just reply to this email to add to your case. PulsePay staff will never ask for your PIN, ` +
            `password or one-time codes.`,
        ),
    ),
    { preheader: `${title} — case ${reference}` },
  );
}

function quoted(text: string, tone: "neutral" | "caution" | "positive"): string {
  return notice(tone, text);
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

/*
 * The in-app notice, and a push to the phone. Every notice opens the case it is about, so the
 * customer can read the whole update instead of a two-line preview.
 */
async function inApp(ticket: NotifiableTicket, title: string, body: string): Promise<void> {
  if (!ticket.userId) return;
  try {
    await notifyUser({
      userId: ticket.userId,
      title,
      body,
      type: "support",
      category: "ACCOUNT",
      iconType: "info",
      actionType: "INTERNAL_ROUTE",
      actionTarget: `/support/${ticket.reference}`,
      actionLabel: "View case",
      data: { url: `/support/${ticket.reference}`, reference: ticket.reference },
      dedupeKey: `support:${ticket.reference}:${randomUUID()}`,
    });
  } catch (e: any) {
    console.error(`[SupportNotify] notice failed for ${ticket.reference}:`, e?.message);
  }
}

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

const INTERNAL_SUBJECT_PATTERN = /^(?:escalated|forwarded|auto|system|internal|assistant)\b/i;

export async function notifyTicketCreated(ticket: NotifiableTicket): Promise<void> {
  const title = "We've received your report";
  const subject = (ticket.subject ?? "").trim();
  const line =
    subject && !INTERNAL_SUBJECT_PATTERN.test(subject)
      ? `We're looking into "${subject}". You'll see every update here.`
      : "We're looking into your report. You'll see every update here.";

  if (ticket.source === "admin") {
    // Opened by our team on the customer's behalf, so they would not otherwise know it exists.
    const opened = "We've opened a support case for you";
    await inApp(ticket, opened, `${subject || "Your support case"}. Reference ${ticket.reference}.`);
    const to = await recipient(ticket);
    await email(
      ticket,
      `PulsePay — we've opened a support case for you (${ticket.reference})`,
      shell(
        opened,
        paragraph(`Hi ${to.name},`) +
          paragraph(
            subject
              ? `Our support team has opened a case for you about "${subject}".`
              : "Our support team has opened a case for you.",
          ) +
          (ticket.description ? quoted(ticket.description, "neutral") : "") +
          paragraph(
            "We'll email you when there's an update, and you can follow the case under Help & Support in the PulsePay app.",
          ),
        ticket.reference,
      ),
    );
    return;
  }

  await inApp(ticket, title, `${line} Reference ${ticket.reference}.`);
}

export async function notifyAgentReply(ticket: NotifiableTicket, preview: string): Promise<void> {
  const title = "Our support team has replied";
  const trimmed = preview.length > 160 ? `${preview.slice(0, 160)}…` : preview;
  await inApp(ticket, title, `Case ${ticket.reference}: ${preview}`);
  await email(
    ticket,
    `PulsePay — an update on your case (${ticket.reference})`,
    shell(
      title,
      paragraph(`Hi ${(await recipient(ticket)).name},`) +
        paragraph(`We have replied to your case about "${ticket.subject}":`) +
        quoted(trimmed, "neutral"),
      ticket.reference,
    ),
  );
}

export async function notifyInformationRequested(
  ticket: NotifiableTicket,
  ask: string,
  opts: { uploadsOpen?: boolean } = {},
): Promise<void> {
  const title = "We need a bit more information";
  const how = opts.uploadsOpen
    ? "Reply to this email, or open the case in the PulsePay app to add photos or files."
    : "Reply to this email with the details and we'll carry on.";
  await inApp(
    ticket,
    title,
    opts.uploadsOpen
      ? `${ticket.reference}: we need more information. Open the case to add files, or reply to our email.`
      : `${ticket.reference}: we've emailed you a question and can't continue until you reply to it.`,
  );
  await email(
    ticket,
    `PulsePay — action needed on your case (${ticket.reference})`,
    shell(
      title,
      paragraph(`Hi ${(await recipient(ticket)).name},`) +
        paragraph(`We need something from you to move case ${ticket.reference} forward:`) +
        quoted(ask, "caution") +
        paragraph(how),
      ticket.reference,
    ),
  );
}

export async function notifyResolved(
  ticket: NotifiableTicket,
  resolution: string,
  refund?: { issued: boolean; amount?: number | null },
): Promise<void> {
  const title = "Your case has been resolved";
  const refunded =
    refund?.issued && refund.amount
      ? ` ₦${Number(refund.amount).toLocaleString("en-NG", { minimumFractionDigits: 2 })} has been returned to your wallet.`
      : refund?.issued
        ? " A refund has been issued to your wallet."
        : "";
  await inApp(
    ticket,
    title,
    `Case ${ticket.reference}: ${resolution}${refunded} Open the case to confirm, or tell us if it isn't fixed.`,
  );

  const refundLine =
    refund?.issued && refund.amount
      ? paragraph(
          `<strong>₦${Number(refund.amount).toLocaleString("en-NG", { minimumFractionDigits: 2 })}</strong> has been returned to your wallet.`,
          { html: true },
        )
      : refund?.issued
        ? paragraph("A refund has been issued to your wallet.")
        : "";

  await email(
    ticket,
    `PulsePay — your case is resolved (${ticket.reference})`,
    shell(
      title,
      paragraph(`Hi ${(await recipient(ticket)).name},`) +
        paragraph(`Here is what we found on "${ticket.subject}":`) +
        quoted(resolution, "positive") +
        refundLine +
        paragraph(
          `If this is not right, open the case and choose <strong>Still not resolved</strong> — it goes ` +
            `straight back to our team.`,
          { html: true },
        ),
      ticket.reference,
    ),
  );
}

export async function notifyRejected(ticket: NotifiableTicket, reason: string): Promise<void> {
  const title = "We've completed our review of your report";
  await inApp(
    ticket,
    title,
    `Case ${ticket.reference}: ${reason} If you have more information, open the case and choose I disagree.`,
  );

  await email(
    ticket,
    `PulsePay — an update on your report (${ticket.reference})`,
    shell(
      title,
      paragraph(`Hi ${(await recipient(ticket)).name},`) +
        paragraph(
          `We've finished reviewing your report about "${ticket.subject}". We were not able to approve ` +
            `the resolution you asked for. Here is what we found:`,
        ) +
        quoted(reason, "neutral") +
        paragraph(
          `If you have more information that could change this, open the case and choose ` +
            `<strong>Still not resolved</strong> — it goes straight back to our team for another look.`,
          { html: true },
        ),
      ticket.reference,
    ),
  );
}

export async function notifyEscalated(ticket: NotifiableTicket): Promise<void> {
  const title = "Your case has been prioritised";
  const line = customerCaseAgeMessage({ ...ticket, status: "ESCALATED" });
  await inApp(ticket, title, `Case ${ticket.reference}: ${line}`);
}

export async function alertCaseOverdue(
  ticket: NotifiableTicket,
  kind: "first_response" | "resolution",
): Promise<void> {
  const to = emailConfig.internalAlertEmail;
  if (!to) return;
  const missed = kind === "first_response" ? "first reply" : "resolution";
  try {
    await sendEmail({
      to,
      subject: `[Overdue case] ${ticket.reference} — past its ${missed} target`,
      html: `<p>Case <strong>${escapeHtml(ticket.reference)}</strong> (${escapeHtml(
        ticket.priority ?? "normal",
      )}) is past its ${missed} target.</p>
      <p>Subject: ${escapeHtml(ticket.subject ?? "")}</p>
      <p>Opened: ${new Date(ticket.createdAt).toISOString()}</p>
      <p><a href="https://pulsepay.com.ng/admin">Open the support queue</a></p>`,
    });
  } catch (e: any) {
    console.error(`[SupportNotify] overdue-case alert failed for ${ticket.reference}:`, e?.message);
  }
}

export async function alertPublicEnquiryReceived(ticket: NotifiableTicket): Promise<void> {
  const name = ((ticket.contactName ?? "").replace(/\s+/g, " ").trim() || "a visitor").slice(0, 80);
  const from = (ticket.contactEmail ?? "").trim();
  const phone = (ticket.contactPhone ?? "").trim();
  const subject = (ticket.subject ?? "").trim();

  enqueueEmail({
    dedupeKey: `public-enquiry:${ticket.reference}`,
    to: emailConfig.customerInboxEmail,
    userId: null,
    category: "public_enquiry_alert",
    subject: `New enquiry from ${name} — ${ticket.reference}`,
    ...(from ? { replyTo: from } : {}),
    html:
      `<p><strong>${escapeHtml(name)}</strong> sent a message from the website.</p>` +
      `<p>Case <strong>${escapeHtml(ticket.reference)}</strong>` +
      (subject ? ` — ${escapeHtml(subject)}` : "") +
      `</p>` +
      `<p>Reply to this email to answer them directly.<br />` +
      `Email: ${escapeHtml(from || "no address supplied")}` +
      (phone ? `<br />Phone: ${escapeHtml(phone)}` : "") +
      (ticket.category || ticket.issueType
        ? `<br />Filed as: ${escapeHtml(`${ticket.category ?? "other"} / ${ticket.issueType ?? "question"}`)}`
        : "") +
      `</p>` +
      `<blockquote style="margin:16px 0;padding:12px 16px;border-left:3px solid ${EMAIL_BRAND.line};white-space:pre-wrap">` +
      `${escapeHtml((ticket.description ?? "").trim() || "(no message)")}` +
      `</blockquote>` +
      `<p><a href="https://pulsepay.com.ng/admin">Open the support queue</a></p>`,
  });
}

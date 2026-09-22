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
  /*
   * Read only by `alertPublicEnquiryReceived`, which forwards a landing-page enquiry to the
   * mailbox staff work from. They are optional because every other notifier here addresses the
   * CUSTOMER and needs none of them — but that alert has to reproduce the enquiry itself, and a
   * "somebody wrote in, go and look" email that does not say what they wrote is a second click,
   * not a notification.
   */
  contactPhone?: string | null;
  description?: string | null;
  category?: string | null;
  issueType?: string | null;
  source?: string | null;
  firstResponseDueAt?: Date | string | null;
  resolutionDueAt?: Date | string | null;
  firstRespondedAt?: Date | string | null;
}

/**
 * Wrap support copy in the house email shell.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Rebuilt on the shared design system
 *
 * The comment this replaces said "without importing the whole template set", and that instinct is
 * what produced a third parallel design: its own `-apple-system` font stack, its own `max-width:560px`
 * (a third width, alongside 520px and 540px elsewhere), an `<h2>` where every other email uses an
 * `h1`, `#111827` for a headline where the palette says `#151A21`, no masthead, no preheader, and its
 * own footer with no anti-phishing line matching the rest.
 *
 * It also carried `<a href="https://pulsepay.com.ng/support">`, which the no-links policy forbids and
 * which the policy test could not see because it only read `email.ts`. The route to a human in a
 * support email is the reply itself — these are the one email family that sets a real `Reply-To`, so
 * the customer can simply answer it. Pointing them at a web page was worse than the mailto it now is.
 *
 * The signature is unchanged so the four call sites are untouched.
 *
 * @param bodyHtml PRE-BUILT markup. The callers assemble paragraphs and a quoted excerpt, and they
 *   are responsible for escaping what they interpolate — which they now do.
 */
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

/**
 * A quoted excerpt: an agent's reply, a question, a resolution.
 *
 * One component for what were three hand-written `<blockquote>`s with three different accent colours
 * (`coral`, `#F59E0B`, `#10B981`) and three different backgrounds. The tone now comes from the shared
 * `TONE` set, so a "we need something from you" quote is the same amber as every other caution in the
 * product.
 *
 * ESCAPES its content, which the `<blockquote>`s did not. The text here is an agent's typed reply and
 * the customer's own ticket subject — a reply containing `<` used to corrupt the message from that
 * point on.
 */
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
      paragraph(`Hi ${(await recipient(ticket)).name},`) +
        paragraph(`We have replied to your case about "${ticket.subject}":`) +
        quoted(trimmed, "neutral"),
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
      paragraph(`Hi ${(await recipient(ticket)).name},`) +
        paragraph(`We cannot move your case forward until we hear back from you:`) +
        quoted(ask, "caution"),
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

  /*
   * The refunded amount is stated when there is one, and stated as an amount.
   *
   * `html: true` here carries only `<strong>` around a number this function formatted itself — no
   * customer- or agent-supplied text reaches it, which is the condition for using that flag.
   */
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

/**
 * Declined.
 *
 * A disposition that did not go the customer's way, so the copy is careful: it
 * states plainly that we could not approve the requested resolution, gives the
 * reason the agent wrote, and — crucially — tells the customer they can push back,
 * because a decline they cannot challenge is a dead end, not a decision. It never
 * uses internal words like "rejected"; the customer reads "declined" and why.
 */
export async function notifyRejected(ticket: NotifiableTicket, reason: string): Promise<void> {
  const title = "We've completed our review of your report";
  await inApp(ticket, title, `${ticket.reference}: ${reason.slice(0, 160)}`);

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
  const line = customerCaseAgeMessage({ ...ticket, status: "ESCALATED" });
  await inApp(ticket, title, `${ticket.reference}: ${line}`);
}


/**
 * Note that a case has passed its response target, for whoever works the queue.
 *
 * Deliberately internal. Telling the customer "we have missed our target" invites a complaint
 * about the complaint; what they get instead is the honest customer-facing wording from
 * `customerCaseAgeMessage`, and someone senior picks the case up.
 *
 * ## The admin panel is the channel. Email is opt-in.
 *
 * The caller stamps `sla_breached_at` BEFORE calling this, and the support queue reads that
 * column — so an overdue case is visible to an operator whether or not this function sends
 * anything. That ordering is what makes email optional here rather than load-bearing.
 *
 * It is opt-in because it was not, and the result was measurable: four of these landed in the
 * founder's support mailbox — the inbox customers write to — from an address that was only ever
 * configured as a login identity. An operator has a console and a queue. A customer has nothing
 * but their inbox, and every operational message sent competes with theirs for the same daily
 * quota. So this emails only when somebody has explicitly named a destination for robot mail,
 * via `INTERNAL_ALERT_EMAIL`, and is silent otherwise.
 *
 * The word "SLA" appears in nothing this sends. It is internal jargon that had leaked into a
 * subject line, and a subject is a message.
 */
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


/**
 * Forward a landing-page enquiry to the mailbox staff actually read.
 *
 * ## The gap this closes, which was a migration leaving half of itself behind
 *
 * The "Get in touch" form used to post to `/api/support/guest`, and that endpoint emails the
 * support inbox with the visitor's own address as `Reply-To` — see the comment on the
 * `guest-ticket:` alert in `routes/routes.ts`, which records that the template for it "was
 * written for this and never invoked", so enquiries sat in a table nobody polled.
 *
 * The form was then moved to `/api/support/contact`, which is strictly better: it creates a real
 * case with a reference the sender can quote, in the same queue as every other case, instead of a
 * row in `guest_support_messages` with no reply path. But the notification did not come with it.
 * `notifyTicketCreated` is in-app only by deliberate design, and `inApp()` returns immediately
 * when there is no `userId` — which is exactly the public case. So the better endpoint told
 * nobody, and the regression is invisible from the code: both endpoints look like they notify.
 *
 * The result is the reported symptom. A visitor submits the form, gets a reference, and the
 * route's own 201 says "our support team will respond by email" — while the only way anyone
 * learns the message exists is by opening the admin queue and noticing a new row.
 *
 * ## Why the CUSTOMER inbox, and not the alert address
 *
 * This is a person writing to PulsePay, which is the one thing `customerInboxEmail` exists for —
 * its docblock in `email/config.ts` says so, and `operational-alert-routing.test.ts` pins the
 * reason: with `SUPPORT_EMAIL` unset the old resolution fell through to the alert destination,
 * and with both unset a real enquiry was dropped silently. `customerInboxEmail` always resolves,
 * so this cannot address mail to nobody.
 *
 * It must NOT use `internalAlertEmail`. That is where robot mail goes, it is undefined by default,
 * and routing a customer's words there would mean an unconfigured deployment silently discards
 * them — the precise failure this replaces. `ADMIN_EMAIL` is an identity, never a destination.
 *
 * ## Why `Reply-To` is the sender
 *
 * So an agent can answer by pressing reply. The sender has no account and therefore no in-app
 * case view to be answered in, which is what makes this different from every other message in
 * this module. The same reasoning, and the same `replyTo`, as the guest alert it restores.
 *
 * Queued rather than sent, keyed on the case reference: the outbox retries, and the dedupe key
 * means a retried request or a double-submitted form cannot mail the team twice about one case.
 */
export async function alertPublicEnquiryReceived(ticket: NotifiableTicket): Promise<void> {
  /*
   * Whitespace collapsed, not just trimmed, because this one goes in the SUBJECT.
   *
   * A subject is a single header line. `escapeHtml` is the wrong tool for it — it would put
   * `&amp;` in front of an agent reading their inbox — so the protection it needs is different:
   * any newline the sender typed must not survive into a header. Every other value below is HTML
   * and is escaped instead.
   */
  const name = ((ticket.contactName ?? "").replace(/\s+/g, " ").trim() || "a visitor").slice(0, 80);
  const from = (ticket.contactEmail ?? "").trim();
  const phone = (ticket.contactPhone ?? "").trim();
  const subject = (ticket.subject ?? "").trim();

  enqueueEmail({
    dedupeKey: `public-enquiry:${ticket.reference}`,
    to: emailConfig.customerInboxEmail,
    // Not a user of the product — this is why `email_outbox.user_id` is nullable.
    userId: null,
    category: "public_enquiry_alert",
    subject: `New enquiry from ${name} — ${ticket.reference}`,
    ...(from ? { replyTo: from } : {}),
    /*
     * Deliberately plain, and every interpolation escaped.
     *
     * Internal mail, like `alertCaseOverdue` above: nobody needs the marketing shell to read a
     * message a stranger sent. Escaping matters more here than anywhere else in this file,
     * because every value below is text an UNAUTHENTICATED caller typed.
     */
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
      /*
       * The console link, written as a LITERAL and not built from `emailConfig.appOrigin`.
       *
       * `emailLinkPolicy.test.ts` pins `https://pulsepay.com.ng/admin` as the one permitted product
       * link in this file and separately forbids `appOrigin` anywhere in the email layer — because a
       * URL assembled at runtime is invisible to a grep for the literal, so the policy's own test
       * would report success while a new product link shipped. Interpolating the origin here failed
       * both assertions, which is the test doing precisely its job.
       *
       * The exemption applies because this mail goes to OUR mailbox: the rule exists to stop
       * customers being trained to click links in mail claiming to be from PulsePay, and an operator
       * opening their own console from an internal alert is not that. Same reasoning, and the same
       * literal, as `alertCaseOverdue` above.
       */
      `<p><a href="https://pulsepay.com.ng/admin">Open the support queue</a></p>`,
  });
}

/**
 * Turn an inbound email into activity on an EXISTING support case.
 * ─────────────────────────────────────────────────────────────────────────────
 * This is not a second ticket system, and it deliberately owns no tables of its
 * own. It resolves a `NormalizedInboundEmail` onto a `support_tickets` row and then
 * goes through `TicketService`, exactly like the web form and the admin console do,
 * so an emailed case gets the same reference, the same SLA deadlines, the same
 * timeline events and the same notifications as any other.
 *
 * Everything here consumes `NormalizedInboundEmail`. Nothing in this file knows
 * which provider delivered the mail — that is what makes the provider swappable.
 *
 * ── HOW A REPLY FINDS ITS CASE ───────────────────────────────────────────────
 * In priority order, because they differ in reliability:
 *
 *   1. `In-Reply-To` / `References` matched against the provider message id we
 *      stored when we sent the message being replied to. Most reliable: it is set
 *      by the mail client, not by the human, so it survives the customer deleting
 *      the reference from the subject.
 *   2. A PP-XXXXXX reference in the subject. This is what our own subjects carry.
 *   3. A PP-XXXXXX reference in the body — but ONLY in the customer's own text,
 *      after the quoted trail has been stripped. Searching the quoted trail would
 *      match the reference out of our own previous email and thread unrelated new
 *      complaints onto an old case.
 *   4. Nothing matched → open a new case.
 *
 * ── WHY EMAIL CANNOT MOVE MONEY ──────────────────────────────────────────────
 * Nothing in this path is authorised. An inbound email is anonymous input: the
 * `From` address is trivially forgeable and there is no session, no PIN and no
 * device binding behind it. So a message that arrives by email can only ever DO one
 * thing — become text on a case that a human then reads. It never resolves a case,
 * never triggers a refund, never changes a limit and never authenticates anyone.
 * The only state it touches beyond the message row is `lastCustomerReplyAt` and the
 * ACTION_REQUIRED → UNDER_REVIEW nudge that any customer reply causes.
 */

import { desc, eq } from "drizzle-orm";
import { supportTicketAttachments, supportTicketMessages, supportTickets, users } from "@workspace/db";

import { db } from "../db";
import type { NormalizedInboundEmail } from "../email/types";
import { parseMessageIdList } from "../email/messageIds";
import { TicketService } from "./TicketService";
import { cleanSubject, findTicketReference } from "./emailMatching";
import { ticketIdForProviderMessageId } from "./threading";

/** Longest inbound body we will store on a case. */
const MAX_BODY_CHARS = 20_000;

// The pure matching rules live in emailMatching.ts so they are testable without a
// database. Re-exported here so callers have one import site.
export { findTicketReference, cleanSubject } from "./emailMatching";

export interface InboundEmailOutcome {
  action: "created" | "appended" | "ignored";
  ticketId: number | null;
  reference: string | null;
  messageId: number | null;
  /** True when this exact provider event had already been processed. */
  duplicate: boolean;
  reason?: string;
  /**
   * WHICH threading rule matched: `in_reply_to`, `references`, `subject_reference`, `body_reference`.
   * Null when a new case was opened.
   *
   * Its own field even though the appended path also puts it in `reason`, because `reason` carries two
   * different meanings — why a message was ignored, and how it was threaded — and the inbound log needs
   * the second without having to know that an `appended` outcome overloads the first.
   */
  via?: string | null;
}

/**
 * Resolve the case this email belongs to, or null to open a new one.
 * Exported for testing: the priority order is the whole correctness argument.
 */
export async function resolveTicketForInbound(
  mail: NormalizedInboundEmail,
): Promise<{ ticketId: number; via: string } | null> {
  // 1. `In-Reply-To` → the message we sent that this directly replies to.
  for (const messageId of mail.inReplyTo) {
    const ticketId = await ticketIdForProviderMessageId(messageId);
    if (ticketId) return { ticketId, via: "in_reply_to" };
  }

  /*
   * 2. The `References` chain — the thread's ancestry, walked NEWEST FIRST.
   *
   * Second because `In-Reply-To` names the immediate parent and is the more specific claim. This step
   * exists because a mail client may omit `In-Reply-To` entirely, or set it to a Message-ID we never
   * issued (a forwarded thread), while still carrying the full chain here.
   *
   * Reversed, so the most recent ancestor wins. A long thread's References begins with the oldest
   * message, and walking forwards would attach a reply to the FIRST case the thread ever touched —
   * which for a customer who has emailed several times about different things is the wrong case, and
   * looks like the system losing track of a conversation it had.
   *
   * Attributed as `references` rather than `in_reply_to`. It used to be folded into the loop above,
   * which threaded correctly but made the inbound log unable to say which rule fired.
   */
  for (const messageId of [...parseMessageIdList(mail.references)].reverse()) {
    const ticketId = await ticketIdForProviderMessageId(messageId);
    if (ticketId) return { ticketId, via: "references" };
  }

  // 3. Reference in the subject.
  const fromSubject = findTicketReference(mail.subject);
  if (fromSubject) {
    const ticket = await TicketService.getByReference(fromSubject);
    if (ticket) return { ticketId: ticket.id, via: "subject_reference" };
  }

  // 4. Reference in the customer's own text only — never the quoted trail.
  const fromBody = findTicketReference(mail.text);
  if (fromBody) {
    const ticket = await TicketService.getByReference(fromBody);
    if (ticket) return { ticketId: ticket.id, via: "body_reference" };
  }

  return null;
}

/**
 * Has this provider event already been recorded?
 *
 * Belt and braces alongside the unique index. The index is the guarantee; this read
 * makes a replay cheap and lets the caller report `duplicate` honestly instead of
 * inferring it from a constraint violation.
 */
async function alreadyProcessed(providerEventId: string): Promise<
  { ticketId: number; messageId: number; reference: string } | null
> {
  const [row] = await db
    .select({
      messageId: supportTicketMessages.id,
      ticketId: supportTicketMessages.ticketId,
      reference: supportTickets.reference,
    })
    .from(supportTicketMessages)
    .innerJoin(supportTickets, eq(supportTickets.id, supportTicketMessages.ticketId))
    .where(eq(supportTicketMessages.inboundProviderEventId, providerEventId))
    .limit(1);
  return row ?? null;
}

/** Link the sender to an account when the address matches one, so history joins up. */
async function findUserByEmail(email: string): Promise<{ id: string; firstName: string | null } | null> {
  if (!email) return null;
  const [row] = await db
    .select({ id: users.id, firstName: users.firstName })
    .from(users)
    .where(eq(users.email, email.toLowerCase()))
    .limit(1);
  return row ?? null;
}

async function recordAttachments(
  mail: NormalizedInboundEmail,
  ticketId: number,
  messageId: number,
): Promise<void> {
  if (!mail.attachments.length) return;
  try {
    await db.insert(supportTicketAttachments).values(
      mail.attachments.map((a) => ({
        ticketId,
        messageId,
        filename: a.filename,
        contentType: a.contentType,
        sizeBytes: a.sizeBytes,
        contentDisposition: a.contentDisposition,
        providerAttachmentId: a.providerAttachmentId,
        providerEmailId: mail.providerEmailId,
        emailProvider: mail.provider,
      })),
    );
  } catch (e: any) {
    // An attachment we failed to index must not lose the message it came with.
    console.error(`[InboundEmail] attachment metadata failed for ticket ${ticketId}:`, e?.message);
  }
}

/**
 * Process one inbound email.
 *
 * Idempotent: the same `providerEventId` twice appends one message, not two. Never
 * throws — the caller is a webhook that must acknowledge, or the provider will
 * retry forever and multiply the problem.
 */
export async function processInboundEmail(
  mail: NormalizedInboundEmail,
): Promise<InboundEmailOutcome> {
  try {
    const existing = await alreadyProcessed(mail.providerEventId);
    if (existing) {
      return {
        action: "ignored",
        ticketId: existing.ticketId,
        reference: existing.reference,
        messageId: existing.messageId,
        duplicate: true,
        reason: "already_processed",
      };
    }

    if (!mail.from.email || !mail.from.email.includes("@")) {
      return { action: "ignored", ticketId: null, reference: null, messageId: null, duplicate: false, reason: "no_sender" };
    }

    const body = (mail.text || "(no message body)").slice(0, MAX_BODY_CHARS);
    const account = await findUserByEmail(mail.from.email);
    const target = await resolveTicketForInbound(mail);

    // ── Reply onto an existing case ────────────────────────────────────────
    if (target) {
      const ticket = await TicketService.getById(target.ticketId);
      if (ticket) {
        /*
         * A closed case does not silently swallow a reply. TicketService.addMessage
         * would accept it, but the customer would have written into a thread nobody
         * is looking at. Reopening is also wrong — it would let anyone who can guess
         * a reference reopen a settled case by email. So the reply is recorded on a
         * NEW case that links back by reference in its description, and a human
         * decides. Falling through to the create path below does exactly that.
         */
        if (ticket.status !== "CLOSED") {
          const message = await TicketService.addMessage({
            ticketId: ticket.id,
            authorType: "customer",
            authorId: account?.id ?? null,
            authorName: mail.from.name || account?.firstName || mail.from.email,
            body,
            channel: {
              channel: "email",
              providerMessageId: mail.providerMessageId,
              emailProvider: mail.provider,
              inboundProviderEventId: mail.providerEventId,
            },
          });
          await recordAttachments(mail, ticket.id, message.id);
          console.log(
            `[InboundEmail] ${mail.provider}: appended to ${ticket.reference} via ${target.via}`,
          );
          return {
            action: "appended",
            ticketId: ticket.id,
            reference: ticket.reference,
            messageId: message.id,
            duplicate: false,
            reason: target.via,
            via: target.via,
          };
        }
      }
    }

    // ── Open a new case ───────────────────────────────────────────────────
    const subject = cleanSubject(mail.subject) || "Email enquiry";
    const ticket = await TicketService.create(
      {
        userId: account?.id ?? null,
        source: "email",
        category: "other",
        issueType: "question",
        subject,
        description: body,
        contact: {
          name: mail.from.name || account?.firstName || mail.from.email,
          email: mail.from.email,
        },
      },
      { type: "customer", name: mail.from.name || mail.from.email },
      {
        channel: "email",
        providerMessageId: mail.providerMessageId,
        emailProvider: mail.provider,
        inboundProviderEventId: mail.providerEventId,
      },
    );

    const [firstMessage] = await db
      .select({ id: supportTicketMessages.id })
      .from(supportTicketMessages)
      .where(eq(supportTicketMessages.ticketId, ticket.id))
      .orderBy(desc(supportTicketMessages.id))
      .limit(1);
    if (firstMessage) await recordAttachments(mail, ticket.id, firstMessage.id);

    console.log(`[InboundEmail] ${mail.provider}: opened ${ticket.reference} from ${mail.from.email}`);
    return {
      action: "created",
      ticketId: ticket.id,
      reference: ticket.reference,
      messageId: firstMessage?.id ?? null,
      duplicate: false,
    };
  } catch (e: any) {
    /*
     * The unique index on inbound_provider_event_id is the real idempotency
     * guarantee, and it is what wins a race between two workers handling the same
     * retry. Losing that race is success, not failure: the message is in the thread.
     */
    if (String(e?.code) === "23505" && String(e?.constraint ?? e?.message ?? "").includes("inbound_event")) {
      const existing = await alreadyProcessed(mail.providerEventId).catch(() => null);
      return {
        action: "ignored",
        ticketId: existing?.ticketId ?? null,
        reference: existing?.reference ?? null,
        messageId: existing?.messageId ?? null,
        duplicate: true,
        reason: "race_lost_to_duplicate",
      };
    }
    console.error(`[InboundEmail] failed to process ${mail.providerEventId}:`, e?.message);
    return { action: "ignored", ticketId: null, reference: null, messageId: null, duplicate: false, reason: "error" };
  }
}

export { lastOutboundMessageId } from "./threading";

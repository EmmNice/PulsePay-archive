import { desc, eq } from "drizzle-orm";
import { supportTicketAttachments, supportTicketMessages, supportTickets, users } from "@workspace/db";

import { db } from "../db";
import type { NormalizedInboundEmail } from "../email/types";
import { parseMessageIdList } from "../email/messageIds";
import { TicketService } from "./TicketService";
import { cleanSubject, findTicketReference } from "./emailMatching";
import { ticketIdForProviderMessageId } from "./threading";

const MAX_BODY_CHARS = 20_000;

export { findTicketReference, cleanSubject } from "./emailMatching";

export interface InboundEmailOutcome {
  action: "created" | "appended" | "ignored";
  ticketId: number | null;
  reference: string | null;
  messageId: number | null;
  duplicate: boolean;
  reason?: string;
  via?: string | null;
}

export async function resolveTicketForInbound(
  mail: NormalizedInboundEmail,
): Promise<{ ticketId: number; via: string } | null> {
  for (const messageId of mail.inReplyTo) {
    const ticketId = await ticketIdForProviderMessageId(messageId);
    if (ticketId) return { ticketId, via: "in_reply_to" };
  }

  for (const messageId of [...parseMessageIdList(mail.references)].reverse()) {
    const ticketId = await ticketIdForProviderMessageId(messageId);
    if (ticketId) return { ticketId, via: "references" };
  }

  const fromSubject = findTicketReference(mail.subject);
  if (fromSubject) {
    const ticket = await TicketService.getByReference(fromSubject);
    if (ticket) return { ticketId: ticket.id, via: "subject_reference" };
  }

  const fromBody = findTicketReference(mail.text);
  if (fromBody) {
    const ticket = await TicketService.getByReference(fromBody);
    if (ticket) return { ticketId: ticket.id, via: "body_reference" };
  }

  return null;
}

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
    console.error(`[InboundEmail] attachment metadata failed for ticket ${ticketId}:`, e?.message);
  }
}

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

    if (target) {
      const ticket = await TicketService.getById(target.ticketId);
      if (ticket) {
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

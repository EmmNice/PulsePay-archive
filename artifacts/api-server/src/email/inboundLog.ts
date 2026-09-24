import { desc, eq, sql } from "drizzle-orm";
import { inboundEmails } from "@workspace/db";
import { db } from "../db.js";
import type { NormalizedInboundEmail } from "./types.js";

export type ThreadedBy = "in_reply_to" | "references" | "ticket_reference" | "none";

export interface InboundPersistResult {
  id: number | null;
  duplicate: boolean;
}

export async function persistInboundEmail(
  mail: NormalizedInboundEmail,
): Promise<InboundPersistResult> {
  try {
    const rows = await db
      .insert(inboundEmails)
      .values({
        messageId: mail.providerMessageId,
        inReplyTo: mail.inReplyTo?.[0] ?? null,
        references: mail.references ?? null,
        fromAddress: mail.from.email,
        toAddresses: mail.to ?? [],
        ccAddresses: mail.cc ?? [],
        subject: mail.subject ?? null,
        textBody: mail.fullText || null,
        htmlBody: mail.html ?? null,
        hasAttachments: (mail.attachments?.length ?? 0) > 0,
      })
      .onConflictDoNothing({ target: inboundEmails.messageId })
      .returning({ id: inboundEmails.id });

    if (rows.length === 0) return { id: null, duplicate: true };
    return { id: rows[0]!.id, duplicate: false };
  } catch (err: any) {
    console.error(`[email:inboundLog] could not persist inbound email — ${err?.message ?? "unknown"}`);
    return { id: null, duplicate: false };
  }
}

export async function recordThreadingOutcome(
  id: number,
  outcome: {
    ticketId: number | null;
    conversationId?: string | null;
    threadedBy: ThreadedBy;
    error?: string | null;
  },
): Promise<void> {
  await db
    .update(inboundEmails)
    .set({
      ticketId: outcome.ticketId,
      conversationId: outcome.conversationId ?? null,
      threadedBy: outcome.threadedBy,
      processedAt: new Date(),
      processingError: outcome.error ? String(outcome.error).slice(0, 500) : null,
    })
    .where(eq(inboundEmails.id, id))
    .catch((err) => {
      console.error(`[email:inboundLog] could not stamp threading outcome — ${err?.message}`);
    });
}

export function threadedByFromVia(via: string | null | undefined): ThreadedBy {
  if (via === "in_reply_to") return "in_reply_to";
  if (via === "references") return "references";
  if (via === "subject_reference" || via === "body_reference") return "ticket_reference";
  return "none";
}

export async function listInboundEmails(opts?: {
  limit?: number;
  offset?: number;
  filter?: "all" | "unmatched" | "errors";
}) {
  const limit = Math.min(opts?.limit ?? 100, 300);
  const offset = opts?.offset ?? 0;
  const filter = opts?.filter ?? "all";

  const base = db.select().from(inboundEmails);

  const rows =
    filter === "unmatched"
      ? await base
          .where(sql`${inboundEmails.ticketId} IS NULL AND ${inboundEmails.conversationId} IS NULL`)
          .orderBy(desc(inboundEmails.createdAt))
          .limit(limit)
          .offset(offset)
      : filter === "errors"
        ? await base
            .where(sql`${inboundEmails.processingError} IS NOT NULL`)
            .orderBy(desc(inboundEmails.createdAt))
            .limit(limit)
            .offset(offset)
        : await base.orderBy(desc(inboundEmails.createdAt)).limit(limit).offset(offset);

  return rows.map((r) => ({
    ...r,
    matched: r.ticketId !== null || r.conversationId !== null,
    bodyIsEmpty: !r.textBody && !r.htmlBody,
  }));
}

export async function inboundEmailCounts(): Promise<{
  total: number;
  unmatched: number;
  errors: number;
}> {
  const result: any = await db.execute(sql`
    SELECT
      count(*)::int AS total,
      count(*) FILTER (WHERE ticket_id IS NULL AND conversation_id IS NULL)::int AS unmatched,
      count(*) FILTER (WHERE processing_error IS NOT NULL)::int AS errors
    FROM inbound_emails
  `);
  const row: any = Array.isArray(result) ? result[0] : (result?.rows?.[0] ?? {});
  return {
    total: Number(row?.total ?? 0) || 0,
    unmatched: Number(row?.unmatched ?? 0) || 0,
    errors: Number(row?.errors ?? 0) || 0,
  };
}

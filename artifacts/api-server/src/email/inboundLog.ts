/**
 * The record of every inbound email, and what it was threaded onto.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Persist FIRST, thread SECOND
 *
 * Before this, an inbound email that matched a ticket became a ticket message and the original was
 * discarded; one that matched nothing was discarded too. That works until something goes wrong, at
 * which point the customer's message is gone and there is no record it ever arrived — "I emailed you
 * last week" was not an answerable question.
 *
 * So the row is written before threading is attempted, and the threading outcome is stamped onto it
 * afterwards. An unmatched message is then a VISIBLE row saying "unmatched", not a silence. A parse
 * failure is a row with `processing_error` set, not an absence.
 *
 * ## Never fabricate a body
 *
 * `text_body` and `html_body` are nullable and NULL means the message genuinely had none. Writing
 * something like "(could not parse body)" would be indistinguishable from a customer who typed that
 * text, and an operator reading the log could not tell a parse failure from a real message. An empty
 * body is displayed as empty; the explanation belongs in `processing_error`, which is a separate
 * column precisely so the body stays evidence.
 */
import { desc, eq, sql } from "drizzle-orm";
import { inboundEmails } from "@workspace/db";
import { db } from "../db.js";
import type { NormalizedInboundEmail } from "./types.js";

export type ThreadedBy = "in_reply_to" | "references" | "ticket_reference" | "none";

export interface InboundPersistResult {
  id: number | null;
  /** True when this Message-ID was already stored, so nothing was written. */
  duplicate: boolean;
}

/**
 * Store the raw inbound message.
 *
 * ## Idempotency, and why it is on Message-ID rather than the provider's event id
 *
 * The unique index is partial on `message_id`, so a provider retrying its webhook does not append a
 * second copy of a customer's reply. Message-ID is the right key because it identifies the EMAIL: two
 * different provider events carrying the same message (a retry, or the same mail delivered to two
 * addresses we own) are the same message and should be one row.
 *
 * A message with no Message-ID is stored anyway, with no dedupe protection. That is the deliberate
 * trade: a malformed message genuinely may not carry one, and refusing those would drop real customer
 * mail to protect against a duplicate.
 */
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
        /*
         * `fullText`, not the quote-stripped `text`. The log is the archive of what arrived; stripping
         * the quoted trail is a presentation decision for the ticket view, and storing only the
         * stripped form would throw away context that a disputed conversation may turn on.
         */
        textBody: mail.fullText || null,
        htmlBody: mail.html ?? null,
        hasAttachments: (mail.attachments?.length ?? 0) > 0,
      })
      .onConflictDoNothing({ target: inboundEmails.messageId })
      .returning({ id: inboundEmails.id });

    if (rows.length === 0) return { id: null, duplicate: true };
    return { id: rows[0]!.id, duplicate: false };
  } catch (err: any) {
    /*
     * Logged and swallowed. The caller is about to file a customer's email onto a support case, and
     * failing that because the AUDIT copy could not be written would lose the message entirely — which
     * is the outcome this table exists to prevent. A missing log row is worse than nothing only if it
     * is silent, so it is logged loudly.
     */
    console.error(`[email:inboundLog] could not persist inbound email — ${err?.message ?? "unknown"}`);
    return { id: null, duplicate: false };
  }
}

/** Stamp the threading outcome onto a stored inbound row. */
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

/**
 * Map the support layer's `via` string onto the log's vocabulary.
 *
 * `resolveTicketForInbound` reports `in_reply_to`, `references`, `subject_reference` or
 * `body_reference`. The last two are collapsed to `ticket_reference` here because from the log's point
 * of view they are one rule — a `PP-` reference was found in the text — and where it was found is not
 * a distinction an operator debugging a mis-thread acts on differently.
 */
export function threadedByFromVia(via: string | null | undefined): ThreadedBy {
  if (via === "in_reply_to") return "in_reply_to";
  if (via === "references") return "references";
  if (via === "subject_reference" || via === "body_reference") return "ticket_reference";
  return "none";
}

/** The inbound log, newest first. */
export async function listInboundEmails(opts?: {
  limit?: number;
  offset?: number;
  /** `unmatched` shows only the rows nothing was found for — the ones needing a human. */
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
    /*
     * A derived flag rather than a stored one, so it cannot disagree with the columns it summarises.
     * The UI needs "was this threaded?" and computing it here keeps one definition.
     */
    matched: r.ticketId !== null || r.conversationId !== null,
    /*
     * Reported explicitly so the screen never has to guess whether an empty body is a parse failure
     * or a genuinely empty message. See the module header.
     */
    bodyIsEmpty: !r.textBody && !r.htmlBody,
  }));
}

/** Counts for the Inbound Log header. */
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

import { emailOutbox } from "@workspace/db";
import { db } from "../db.js";

export interface QueuedEmailInput {
  dedupeKey: string;
  to: string;
  subject: string;
  html: string;
  text?: string;
  category: string;
  userId?: string | null;
  from?: string;
  replyTo?: string;
  nextAttemptAt?: Date;
  campaignSendId?: number | null;
}

export type QueueOutcome =
  | { queued: true; duplicate: false }
  | { queued: false; duplicate: true }
  | { queued: false; duplicate: false; error: string };

export async function queueEmail(input: QueuedEmailInput): Promise<QueueOutcome> {
  const to = input.to?.trim();
  if (!to) return { queued: false, duplicate: false, error: "no recipient" };
  if (!input.dedupeKey) {
    return { queued: false, duplicate: false, error: "no dedupe key" };
  }

  try {
    const inserted = await db
      .insert(emailOutbox)
      .values({
        dedupeKey: input.dedupeKey,
        userId: input.userId ?? null,
        toAddress: to,
        subject: input.subject,
        html: input.html,
        textBody: input.text ?? null,
        fromAddress: input.from ?? null,
        replyTo: input.replyTo ?? null,
        category: input.category.slice(0, 48),
        ...(input.nextAttemptAt ? { nextAttemptAt: input.nextAttemptAt } : {}),
        campaignSendId: input.campaignSendId ?? null,
      })
      .onConflictDoNothing({ target: emailOutbox.dedupeKey })
      .returning({ id: emailOutbox.id });

    if (inserted.length === 0) return { queued: false, duplicate: true };
    return { queued: true, duplicate: false };
  } catch (err: any) {
    const safe = err?.message ? String(err.message).slice(0, 300) : "unknown error";
    console.error(`[email:outbox] could not queue "${input.subject}" to ${to} — ${safe}`);
    return { queued: false, duplicate: false, error: safe };
  }
}

export function enqueueEmail(input: QueuedEmailInput): void {
  void queueEmail(input).catch(() => {});
}

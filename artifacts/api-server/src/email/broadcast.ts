import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { emailBroadcasts, users } from "@workspace/db";
import { db } from "../db.js";
import { usersRowIdOrNull } from "./authorRef.js";
import { broadcastEmailHtml, broadcastBodyToHtml } from "../email.js";
import { emailConfig } from "./config.js";
import { queueEmail } from "./outbox.js";
import { broadcastUnsubscribeUrl } from "./broadcastUnsubscribe.js";
import {
  describeAudience,
  resolveAudience,
  validateAudience,
  type AudienceFilter,
} from "../notifications/audience.js";

export const BROADCAST_CATEGORY = "admin_broadcast";

export const BROADCAST_SUBJECT_MAX = 120;
export const BROADCAST_BODY_MAX = 5_000;

export const BROADCAST_BATCH_SIZE = 50;
export const BROADCAST_BATCH_INTERVAL_MS = 30_000;

export interface BroadcastDraft {
  subject: string;
  bodyText: string;
  filter: AudienceFilter;
}

export function validateBroadcast(draft: BroadcastDraft): string | null {
  const subject = draft.subject?.trim() ?? "";
  const bodyText = draft.bodyText?.trim() ?? "";

  if (!subject) return "A subject is required.";
  if (subject.length > BROADCAST_SUBJECT_MAX) {
    return `The subject is ${subject.length} characters; the maximum is ${BROADCAST_SUBJECT_MAX}.`;
  }
  if (/[\r\n]/.test(subject)) return "The subject cannot contain line breaks.";
  if (!bodyText) return "A message body is required.";
  if (bodyText.length > BROADCAST_BODY_MAX) {
    return `The message is ${bodyText.length} characters; the maximum is ${BROADCAST_BODY_MAX}.`;
  }
  return validateAudience(draft.filter);
}

export function unsubscribeAddress(): string {
  return emailConfig.supportEmail ?? "support@pulsepay.com.ng";
}

export function renderBroadcast(
  draft: Pick<BroadcastDraft, "subject" | "bodyText">,
  userId?: string,
): string {
  return broadcastEmailHtml({
    heading: draft.subject.trim(),
    bodyText: draft.bodyText,
    unsubscribeAddress: unsubscribeAddress(),
    unsubscribeUrl: userId ? broadcastUnsubscribeUrl(userId) : null,
  });
}

export interface BroadcastPreview {
  html: string;
  recipientCount: number;
  skippedCount: number;
  audienceDescription: string;
  scope: string;
}

export async function previewBroadcast(draft: BroadcastDraft): Promise<BroadcastPreview> {
  const [mailable, matched] = await Promise.all([
    resolveAudience(draft.filter, { countOnly: true, mailableOnly: true }),
    resolveAudience(draft.filter, { countOnly: true }),
  ]);

  return {
    html: renderBroadcast(draft),
    recipientCount: mailable.total,
    skippedCount: Math.max(0, matched.total - mailable.total),
    audienceDescription: describeAudience(draft.filter),
    scope: mailable.scope,
  };
}

export interface BroadcastResult {
  broadcastId: number;
  recipientCount: number;
  queuedCount: number;
  skippedCount: number;
  estimatedMinutes: number;
}

export async function sendBroadcast(
  draft: BroadcastDraft,
  actor: { id: string; email: string | null },
): Promise<BroadcastResult> {
  const subject = draft.subject.trim();

  const [mailable, matched] = await Promise.all([
    resolveAudience(draft.filter, { mailableOnly: true }),
    resolveAudience(draft.filter, { countOnly: true }),
  ]);
  const skippedCount = Math.max(0, matched.total - mailable.total);

  const [row] = await db
    .insert(emailBroadcasts)
    .values({
      subject,
      bodyText: draft.bodyText,
      audienceFilter: JSON.stringify(draft.filter ?? {}),
      audienceDescription: describeAudience(draft.filter),
      status: "queued",
      recipientCount: mailable.total,
      queuedCount: 0,
      skippedOptOutCount: skippedCount,
      createdBy: await usersRowIdOrNull(actor.id),
      createdByEmail: actor.email,
    })
    .returning({ id: emailBroadcasts.id });

  const broadcastId = row!.id;

  const recipients = mailable.userIds.length
    ? await db
        .select({ id: users.id, email: users.email })
        .from(users)
        .where(inArray(users.id, mailable.userIds))
    : [];

  const startedAt = Date.now();
  let queuedCount = 0;

  for (let i = 0; i < recipients.length; i++) {
    const recipient = recipients[i]!;
    if (!recipient.email) continue;

    const batch = Math.floor(i / BROADCAST_BATCH_SIZE);
    const nextAttemptAt = new Date(startedAt + (batch + 1) * BROADCAST_BATCH_INTERVAL_MS);

    const outcome = await queueEmail({
      dedupeKey: `broadcast:${broadcastId}:${recipient.id}`,
      to: recipient.email,
      subject,
      html: renderBroadcast({ subject, bodyText: draft.bodyText }, recipient.id),
      category: BROADCAST_CATEGORY,
      userId: recipient.id,
      nextAttemptAt,
    });
    if (outcome.queued) queuedCount++;
  }

  const batches = Math.ceil(Math.max(recipients.length, 1) / BROADCAST_BATCH_SIZE) + 1;
  const estimatedMinutes = Math.ceil((batches * BROADCAST_BATCH_INTERVAL_MS) / 60_000);

  await db
    .update(emailBroadcasts)
    .set({
      queuedCount,
      status: "queued",
      completedAt: new Date(),
    })
    .where(eq(emailBroadcasts.id, broadcastId));

  return {
    broadcastId,
    recipientCount: mailable.total,
    queuedCount,
    skippedCount,
    estimatedMinutes,
  };
}

export async function listBroadcasts(limit = 50) {
  const rows = await db
    .select()
    .from(emailBroadcasts)
    .orderBy(desc(emailBroadcasts.createdAt))
    .limit(limit);

  return rows.map((r) => ({
    ...r,
    audienceFilter: safeParse(r.audienceFilter),
  }));
}

function safeParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

export async function optOutOfBroadcasts(userId: string): Promise<{ changed: boolean }> {
  const updated = await db
    .update(users)
    .set({ broadcastOptOutAt: new Date() })
    .where(and(eq(users.id, userId), isNull(users.broadcastOptOutAt)))
    .returning({ id: users.id });
  return { changed: updated.length > 0 };
}

export async function optInToBroadcasts(userId: string): Promise<{ changed: boolean }> {
  const updated = await db
    .update(users)
    .set({ broadcastOptOutAt: null })
    .where(and(eq(users.id, userId), sql`${users.broadcastOptOutAt} IS NOT NULL`))
    .returning({ id: users.id });
  return { changed: updated.length > 0 };
}

export async function broadcastOptOutState(userId: string): Promise<{ optedOut: boolean; since: Date | null }> {
  const [row] = await db
    .select({ at: users.broadcastOptOutAt })
    .from(users)
    .where(eq(users.id, userId));
  return { optedOut: !!row?.at, since: row?.at ?? null };
}

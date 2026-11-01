import { randomBytes } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { emailCampaigns, emailSends, emailEvents, users } from "@workspace/db";
import { db } from "../db.js";
import { usersRowIdOrNull } from "./authorRef.js";
import { broadcastEmailHtml } from "../email.js";
import { queueEmail } from "./outbox.js";
import { resolveEmailAudience, type ResolvedEmailAudience } from "./audience.js";
import { isSubscribedToCategory } from "./preferences.js";
import { suppressionFor } from "./suppression.js";
import { unsubscribeAddress } from "./broadcast.js";
import {
  applyMergeTags,
  usesMergeTags,
  PREVIEW_MERGE_VALUES,
  type MergeTagValues,
} from "./mergeTags.js";
import {
  EMAIL_CATEGORY_DESCRIPTIONS,
  EMAIL_CATEGORY_LABELS,
  isEmailCategory,
  isOptionalCategory,
  type EmailCategory,
} from "./categories.js";
import { emailConfig } from "./config.js";

export const CAMPAIGN_CATEGORY = "email_campaign";

export const CAMPAIGN_SUBJECT_MAX = 200;
export const CAMPAIGN_BODY_MAX = 20_000;
export const CAMPAIGN_PREHEADER_MAX = 140;

export const CAMPAIGN_BATCH_SIZE = 50;
export const CAMPAIGN_BATCH_INTERVAL_MS = 30_000;

export interface CampaignDraft {
  category: string;
  subject: string;
  preheader?: string | null;
  body: string;
  workspaceId?: string | null;
  scope?: "platform" | "tenant";
  idempotencyKey?: string;
}

export function validateCampaign(draft: CampaignDraft): string | null {
  const subject = draft.subject?.trim() ?? "";
  const body = draft.body?.trim() ?? "";

  if (!isEmailCategory(draft.category)) return `Unknown email category: ${draft.category}`;
  if (!subject) return "A subject is required.";
  if (subject.length > CAMPAIGN_SUBJECT_MAX) {
    return `The subject is ${subject.length} characters; the maximum is ${CAMPAIGN_SUBJECT_MAX}.`;
  }
  if (/[\r\n]/.test(subject)) return "The subject cannot contain line breaks.";

  const preheader = draft.preheader?.trim() ?? "";
  if (preheader.length > CAMPAIGN_PREHEADER_MAX) {
    return `The preview line is ${preheader.length} characters; the maximum is ${CAMPAIGN_PREHEADER_MAX}.`;
  }
  if (/[\r\n]/.test(preheader)) return "The preview line cannot contain line breaks.";
  if (!body) return "A message body is required.";
  if (body.length > CAMPAIGN_BODY_MAX) {
    return `The message is ${body.length} characters; the maximum is ${CAMPAIGN_BODY_MAX}.`;
  }

  const scope = draft.scope ?? "platform";
  if (scope === "tenant" && !draft.workspaceId) {
    return "A tenant send must name a workspace.";
  }
  if (scope === "platform" && draft.workspaceId) {
    return "A platform-wide send must not name a workspace.";
  }
  return null;
}

function newUnsubscribeToken(): string {
  return randomBytes(32).toString("base64url");
}

export function renderCampaign(
  draft: { subject: string; body: string; preheader?: string | null },
  values?: MergeTagValues,
): string {
  const bodyText = values ? applyMergeTags(draft.body, values) : draft.body;
  const preheader = draft.preheader
    ? values
      ? applyMergeTags(draft.preheader, values)
      : draft.preheader
    : undefined;

  return broadcastEmailHtml({
    heading: values ? applyMergeTags(draft.subject.trim(), values) : draft.subject.trim(),
    bodyText,
    unsubscribeAddress: unsubscribeAddress(),
    ...(preheader ? { preheader } : {}),
  });
}

export function renderCampaignSubject(subject: string, values?: MergeTagValues): string {
  const trimmed = subject.trim();
  return values ? applyMergeTags(trimmed, values) : trimmed;
}

export interface CampaignPreview {
  html: string;
  subject: string;
  audience: ResolvedEmailAudience;
  categoryLabel: string;
  categoryDescription: string;
  usesMergeTags: boolean;
  sampleValues: MergeTagValues | null;
}

export async function previewCampaign(draft: CampaignDraft): Promise<CampaignPreview> {
  const category = draft.category as EmailCategory;
  const usesTags = usesMergeTags(draft.body) || usesMergeTags(draft.subject);
  return {
    html: renderCampaign(
      { subject: draft.subject, body: draft.body, preheader: draft.preheader },
      PREVIEW_MERGE_VALUES,
    ),
    subject: renderCampaignSubject(draft.subject, PREVIEW_MERGE_VALUES),
    audience: await resolveEmailAudience(category),
    categoryLabel: EMAIL_CATEGORY_LABELS[category] ?? category,
    categoryDescription: EMAIL_CATEGORY_DESCRIPTIONS[category] ?? "",
    usesMergeTags: usesTags,
    sampleValues: usesTags ? PREVIEW_MERGE_VALUES : null,
  };
}

export interface CampaignDetail {
  campaign: Record<string, any>;
  records: {
    email: string;
    firstName: string | null;
    status: string;
    skipReason: string | null;
    providerMessageId: string | null;
    sentAt: Date | null;
  }[];
  recordCount: number;
  observed: { sent: number; failed: number; skipped: number; queued: number };
}

export async function campaignDetail(
  campaignId: number,
  opts?: { limit?: number },
): Promise<CampaignDetail | null> {
  const [campaign] = await db
    .select()
    .from(emailCampaigns)
    .where(eq(emailCampaigns.id, campaignId));
  if (!campaign) return null;

  const limit = Math.min(opts?.limit ?? 200, 1_000);

  const records = await db
    .select({
      email: emailSends.email,
      firstName: emailSends.firstName,
      status: emailSends.status,
      skipReason: emailSends.skipReason,
      providerMessageId: emailSends.providerMessageId,
      sentAt: emailSends.sentAt,
    })
    .from(emailSends)
    .where(eq(emailSends.campaignId, campaignId))
    .orderBy(emailSends.id)
    .limit(limit);

  const counts: any = await db.execute(sql`
    SELECT
      count(*)::int                                             AS total,
      count(*) FILTER (WHERE status = 'sent')::int              AS sent,
      count(*) FILTER (WHERE status = 'failed')::int            AS failed,
      count(*) FILTER (WHERE status IN ('suppressed','unsubscribed','gone'))::int AS skipped,
      count(*) FILTER (WHERE status = 'queued')::int            AS queued
      FROM email_sends
     WHERE campaign_id = ${campaignId}
  `);
  const c: any = Array.isArray(counts) ? counts[0] : (counts?.rows?.[0] ?? {});
  const n = (v: unknown) => Number(v ?? 0) || 0;

  return {
    campaign: {
      ...campaign,
      categoryLabel: EMAIL_CATEGORY_LABELS[campaign.category as EmailCategory] ?? campaign.category,
    },
    records,
    recordCount: n(c.total),
    observed: {
      sent: n(c.sent),
      failed: n(c.failed),
      skipped: n(c.skipped),
      queued: n(c.queued),
    },
  };
}

export interface CampaignCreated {
  campaignId: number;
  deduplicated: boolean;
  recipientCount: number;
  enqueued: number;
  estimatedMinutes: number;
}

export async function createCampaign(
  draft: CampaignDraft,
  actor: { id: string; email: string | null },
): Promise<CampaignCreated> {
  const invalid = validateCampaign(draft);
  if (invalid) throw new Error(invalid);

  const category = draft.category as EmailCategory;
  const subject = draft.subject.trim();
  const scope = draft.scope ?? "platform";
  const idempotencyKey = draft.idempotencyKey?.trim() || `campaign:${randomBytes(16).toString("hex")}`;

  const inserted = await db
    .insert(emailCampaigns)
    .values({
      workspaceId: scope === "tenant" ? draft.workspaceId! : null,
      scope,
      category,
      subject,
      preheader: draft.preheader?.trim() || null,
      body: draft.body,
      status: "queued",
      idempotencyKey,
      createdBy: await usersRowIdOrNull(actor.id),
      createdByEmail: actor.email,
    })
    .onConflictDoNothing({ target: emailCampaigns.idempotencyKey })
    .returning({ id: emailCampaigns.id });

  if (inserted.length === 0) {
    const [existing] = await db
      .select({ id: emailCampaigns.id, recipientCount: emailCampaigns.recipientCount })
      .from(emailCampaigns)
      .where(eq(emailCampaigns.idempotencyKey, idempotencyKey));
    return {
      campaignId: existing!.id,
      deduplicated: true,
      recipientCount: existing!.recipientCount,
      enqueued: 0,
      estimatedMinutes: 0,
    };
  }

  const campaignId = inserted[0]!.id;

  const audience = await resolveEmailAudience(category, { withIds: true });

  await db
    .update(emailCampaigns)
    .set({ recipientCount: audience.recipientCount })
    .where(eq(emailCampaigns.id, campaignId));

  const html = renderCampaign({ subject, body: draft.body });
  const startedAt = Date.now();
  let enqueued = 0;

  for (let i = 0; i < audience.recipients.length; i++) {
    const recipient = audience.recipients[i]!;

    const sendRow = await db
      .insert(emailSends)
      .values({
        campaignId,
        userId: recipient.userId,
        email: recipient.email,
        firstName: recipient.firstName,
        lastName: recipient.lastName,
        unsubscribeToken: newUnsubscribeToken(),
        status: "queued",
      })
      .onConflictDoNothing({ target: [emailSends.campaignId, emailSends.userId] })
      .returning({ id: emailSends.id });

    if (sendRow.length === 0) continue;

    const batch = Math.floor(i / CAMPAIGN_BATCH_SIZE);
    const nextAttemptAt = new Date(startedAt + (batch + 1) * CAMPAIGN_BATCH_INTERVAL_MS);

    const outcome = await queueEmail({
      dedupeKey: `campaign:${campaignId}:${recipient.userId}`,
      to: recipient.email,
      subject,
      html,
      category: CAMPAIGN_CATEGORY,
      userId: recipient.userId,
      campaignSendId: sendRow[0]!.id,
      nextAttemptAt,
    });
    if (outcome.queued) enqueued++;
  }

  const batches = Math.ceil(Math.max(audience.recipients.length, 1) / CAMPAIGN_BATCH_SIZE) + 1;

  return {
    campaignId,
    deduplicated: false,
    recipientCount: audience.recipientCount,
    enqueued,
    estimatedMinutes: Math.ceil((batches * CAMPAIGN_BATCH_INTERVAL_MS) / 60_000),
  };
}

export type CampaignDeliveryDecision =
  | {
      send: true;
      to: string;
      headers: Record<string, string>;
      subject: string;
      html: string;
    }
  | { send: false; reason: string; status: "suppressed" | "unsubscribed" | "gone" };

export async function prepareCampaignDelivery(
  sendId: number,
): Promise<CampaignDeliveryDecision> {
  const [row] = await db
    .select({
      id: emailSends.id,
      email: emailSends.email,
      userId: emailSends.userId,
      firstName: emailSends.firstName,
      lastName: emailSends.lastName,
      token: emailSends.unsubscribeToken,
      status: emailSends.status,
      campaignId: emailSends.campaignId,
      category: emailCampaigns.category,
      subject: emailCampaigns.subject,
      preheader: emailCampaigns.preheader,
      body: emailCampaigns.body,
    })
    .from(emailSends)
    .innerJoin(emailCampaigns, eq(emailCampaigns.id, emailSends.campaignId))
    .where(eq(emailSends.id, sendId));

  if (!row) {
    return { send: false, reason: "send row no longer exists", status: "gone" };
  }

  const suppression = await suppressionFor(row.email);
  if (suppression) {
    return {
      send: false,
      status: "suppressed",
      reason: `address suppressed (${suppression.reason})`,
    };
  }

  if (row.userId) {
    const subscribed = await isSubscribedToCategory(row.userId, row.category as EmailCategory);
    if (!subscribed) {
      return {
        send: false,
        status: "unsubscribed",
        reason: `customer unsubscribed from ${row.category} after the audience was resolved`,
      };
    }
  }

  let values: MergeTagValues = {
    firstName: row.firstName,
    lastName: row.lastName,
    email: row.email,
  };
  if (row.userId) {
    const [current] = await db
      .select({ firstName: users.firstName, lastName: users.lastName })
      .from(users)
      .where(eq(users.id, row.userId));
    if (current) {
      values = {
        firstName: current.firstName ?? row.firstName,
        lastName: current.lastName ?? row.lastName,
        email: row.email,
      };
    }
  }

  return {
    send: true,
    to: row.email,
    headers: unsubscribeHeaders(row.token, row.category),
    subject: renderCampaignSubject(row.subject, values),
    html: renderCampaign(
      { subject: row.subject, body: row.body, preheader: row.preheader },
      values,
    ),
  };
}

export function unsubscribeHeaders(
  token: string,
  category: string,
): Record<string, string> {
  if (!isOptionalCategory(category)) return {};

  const base = emailConfig.appOrigin?.replace(/\/+$/, "");
  const mailto = `<mailto:${unsubscribeAddress()}?subject=Unsubscribe>`;

  if (!base) return { "List-Unsubscribe": mailto };

  const oneClick = `${base}/api/email/unsubscribe/${encodeURIComponent(token)}`;
  return {
    "List-Unsubscribe": `<${oneClick}>, ${mailto}`,
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  };
}

export async function recordCampaignSendResult(
  sendId: number,
  outcome:
    | { kind: "sent"; providerMessageId: string | null }
    | { kind: "failed"; error: string }
    | { kind: "skipped"; status: "suppressed" | "unsubscribed" | "gone"; reason: string },
): Promise<{ counted: boolean; campaignId: number | null }> {
  const nextStatus =
    outcome.kind === "sent" ? "sent" : outcome.kind === "failed" ? "failed" : outcome.status;

  const claimed = await db
    .update(emailSends)
    .set({
      status: nextStatus,
      sentAt: outcome.kind === "sent" ? new Date() : null,
      providerMessageId: outcome.kind === "sent" ? outcome.providerMessageId : null,
      skipReason:
        outcome.kind === "sent"
          ? null
          : outcome.kind === "failed"
            ? outcome.error.slice(0, 500)
            : outcome.reason.slice(0, 500),
    })
    .where(and(eq(emailSends.id, sendId), eq(emailSends.status, "queued")))
    .returning({ id: emailSends.id, campaignId: emailSends.campaignId });

  if (claimed.length === 0) {
    return { counted: false, campaignId: null };
  }

  const campaignId = claimed[0]!.campaignId;

  const column = outcome.kind === "sent" ? "sent_count" : "failed_count";
  await db.execute(sql`
    UPDATE email_campaigns
       SET ${sql.raw(column)} = ${sql.raw(column)} + 1
     WHERE id = ${campaignId}
  `);

  if (outcome.kind === "sent") {
  }

  await maybeCompleteCampaign(campaignId);
  return { counted: true, campaignId };
}

export async function maybeCompleteCampaign(campaignId: number): Promise<{ completed: boolean }> {
  const claimed: any = await db.execute(sql`
    UPDATE email_campaigns
       SET status = 'completed',
           completed_at = now()
     WHERE id = ${campaignId}
       AND completed_at IS NULL
       AND sent_count + failed_count >= recipient_count
    RETURNING id
  `);

  const rows: any[] = Array.isArray(claimed) ? claimed : (claimed?.rows ?? []);
  return { completed: rows.length > 0 };
}

export async function resolveUnsubscribeToken(token: string): Promise<{
  sendId: number;
  userId: string | null;
  email: string;
  category: string;
  campaignId: number;
} | null> {
  if (!token) return null;
  const [row] = await db
    .select({
      sendId: emailSends.id,
      userId: emailSends.userId,
      email: emailSends.email,
      campaignId: emailSends.campaignId,
      category: emailCampaigns.category,
    })
    .from(emailSends)
    .innerJoin(emailCampaigns, eq(emailCampaigns.id, emailSends.campaignId))
    .where(eq(emailSends.unsubscribeToken, token));
  return row ?? null;
}

export async function listCampaigns(opts?: {
  limit?: number;
  workspaceId?: string | null;
}) {
  const limit = Math.min(opts?.limit ?? 50, 200);

  const rows = opts?.workspaceId
    ? await db
        .select()
        .from(emailCampaigns)
        .where(eq(emailCampaigns.workspaceId, opts.workspaceId))
        .orderBy(desc(emailCampaigns.createdAt))
        .limit(limit)
    : await db.select().from(emailCampaigns).orderBy(desc(emailCampaigns.createdAt)).limit(limit);

  if (rows.length === 0) return [];

  const ids = rows.map((r) => r.id);
  const eventRows: any = await db.execute(sql`
    SELECT s.campaign_id AS campaign_id, e.event_type AS event_type, count(*)::int AS n
      FROM email_events e
      JOIN email_sends s ON s.id = e.send_id
     WHERE s.campaign_id = ANY(${sql.raw(`ARRAY[${ids.join(",")}]`)})
     GROUP BY s.campaign_id, e.event_type
  `);
  const evs: any[] = Array.isArray(eventRows) ? eventRows : (eventRows?.rows ?? []);

  const byCampaign = new Map<number, Record<string, number>>();
  for (const e of evs) {
    const id = Number(e.campaign_id);
    const bucket = byCampaign.get(id) ?? {};
    bucket[String(e.event_type)] = Number(e.n) || 0;
    byCampaign.set(id, bucket);
  }

  return rows.map((r) => ({
    ...r,
    events: {
      delivered: byCampaign.get(r.id)?.delivered ?? 0,
      open: byCampaign.get(r.id)?.open ?? 0,
      click: byCampaign.get(r.id)?.click ?? 0,
      bounce: byCampaign.get(r.id)?.bounce ?? 0,
      complaint: byCampaign.get(r.id)?.complaint ?? 0,
    },
  }));
}

export async function recordEmailEvent(input: {
  sendId: number;
  eventType: "open" | "click" | "bounce" | "complaint" | "delivered";
  detail?: string | null;
  providerEventId?: string | null;
  workspaceId?: string | null;
}): Promise<{ recorded: boolean }> {
  const written = await db
    .insert(emailEvents)
    .values({
      sendId: input.sendId,
      eventType: input.eventType,
      detail: input.detail ? String(input.detail).slice(0, 1_000) : null,
      providerEventId: input.providerEventId ?? null,
      workspaceId: input.workspaceId ?? null,
    })
    .onConflictDoNothing({ target: emailEvents.providerEventId })
    .returning({ id: emailEvents.id });
  return { recorded: written.length > 0 };
}

export async function sendByProviderMessageId(providerMessageId: string) {
  const [row] = await db
    .select({ id: emailSends.id, email: emailSends.email, campaignId: emailSends.campaignId })
    .from(emailSends)
    .where(eq(emailSends.providerMessageId, providerMessageId));
  return row ?? null;
}

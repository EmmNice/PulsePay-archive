import { and, eq, inArray, lte, or, sql } from "drizzle-orm";
import { emailOutbox, type EmailOutboxRow } from "@workspace/db";
import { db } from "../db.js";
import { emailConfig } from "./config.js";
import { sendEmail } from "./send.js";
import { BROADCAST_CATEGORY, unsubscribeAddress } from "./broadcast.js";
import { broadcastUnsubscribeUrl } from "./broadcastUnsubscribe.js";
import {
  EMAIL_CLAIM_STALE_MS,
  EMAIL_MAX_ATTEMPTS,
  EMAIL_OUTBOX_BATCH_SIZE,
  EMAIL_SENT_RETENTION_MS,
  dispositionForSend,
  nextEmailAttemptDelayMs,
} from "./retry.js";

export interface DrainStats {
  claimed: number;
  sent: number;
  retrying: number;
  abandoned: number;
  blocked: number;
}

async function claimDue(limit: number): Promise<EmailOutboxRow[]> {
  const staleBefore = new Date(Date.now() - EMAIL_CLAIM_STALE_MS);

  const claimed = await db.execute(sql`
    UPDATE ${emailOutbox}
       SET status = 'sending',
           attempts = ${emailOutbox.attempts} + 1,
           claimed_at = now()
     WHERE id IN (
       SELECT id FROM ${emailOutbox}
        WHERE (status = 'pending' AND next_attempt_at <= now())
           OR (status = 'sending' AND claimed_at IS NOT NULL AND claimed_at <= ${staleBefore})
        ORDER BY next_attempt_at ASC
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
     )
    RETURNING *
  `);

  const rows: any[] = Array.isArray(claimed) ? claimed : ((claimed as any)?.rows ?? []);
  return rows.map((row) => ({
    ...row,
    toAddress: row.toAddress ?? row.to_address,
    textBody: row.textBody ?? row.text_body,
    fromAddress: row.fromAddress ?? row.from_address,
    replyTo: row.replyTo ?? row.reply_to,
    dedupeKey: row.dedupeKey ?? row.dedupe_key,
    userId: row.userId ?? row.user_id,
    nextAttemptAt: row.nextAttemptAt ?? row.next_attempt_at,
    providerMessageId: row.providerMessageId ?? row.provider_message_id,
    campaignSendId: row.campaignSendId ?? row.campaign_send_id ?? null,
  })) as EmailOutboxRow[];
}

export async function drainEmailOutbox(
  limit = EMAIL_OUTBOX_BATCH_SIZE,
): Promise<DrainStats> {
  const stats: DrainStats = { claimed: 0, sent: 0, retrying: 0, abandoned: 0, blocked: 0 };

  const due = await claimDue(limit);
  if (due.length === 0) return stats;
  stats.claimed = due.length;

  for (const row of due) {
    let campaignHeaders: Record<string, string> | null = null;
    let campaignRendered: { subject: string; html: string } | null = null;
    if (row.campaignSendId) {
      const { prepareCampaignDelivery, recordCampaignSendResult } = await import("./campaigns.js");
      const decision = await prepareCampaignDelivery(row.campaignSendId);

      if (!decision.send) {
        stats.blocked += 1;
        await recordCampaignSendResult(row.campaignSendId, {
          kind: "skipped",
          status: decision.status,
          reason: decision.reason,
        }).catch(() => {});
        await db
          .update(emailOutbox)
          .set({ status: "blocked", lastError: decision.reason.slice(0, 500) })
          .where(eq(emailOutbox.id, row.id))
          .catch(() => {});
        continue;
      }
      campaignHeaders = decision.headers;
      campaignRendered = { subject: decision.subject, html: decision.html };
    }

    const result = await sendEmail({
      to: row.toAddress,
      subject: campaignRendered?.subject ?? row.subject,
      html: campaignRendered?.html ?? row.html,
      ...(row.textBody && !campaignRendered ? { text: row.textBody } : {}),
      from: row.fromAddress ?? emailConfig.transactionalFrom,
      ...(row.replyTo ? { replyTo: row.replyTo } : {}),
      ...(row.category === BROADCAST_CATEGORY
        ? {
            headers: ((): Record<string, string> => {
              const mailto = `<mailto:${unsubscribeAddress()}?subject=Unsubscribe>`;
              const url = row.userId ? broadcastUnsubscribeUrl(row.userId) : null;
              if (!url) return { "List-Unsubscribe": mailto };
              return {
                "List-Unsubscribe": `<${url}>, ${mailto}`,
                "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
              };
            })(),
          }
        : {}),
      ...(campaignHeaders && Object.keys(campaignHeaders).length > 0
        ? { headers: campaignHeaders }
        : {}),
    });

    const disposition = dispositionForSend(result);

    if (disposition.action === "sent") {
      stats.sent += 1;
      await db
        .update(emailOutbox)
        .set({
          status: "sent",
          sentAt: new Date(),
          providerMessageId: result.providerMessageId,
          lastError: null,
        })
        .where(eq(emailOutbox.id, row.id))
        .catch(() => {});
      if (row.campaignSendId) {
        const { recordCampaignSendResult } = await import("./campaigns.js");
        await recordCampaignSendResult(row.campaignSendId, {
          kind: "sent",
          providerMessageId: result.providerMessageId,
        }).catch(() => {});
      }
      continue;
    }

    if (disposition.action === "blocked") {
      stats.blocked += 1;
      await db
        .update(emailOutbox)
        .set({ status: "blocked", lastError: disposition.reason.slice(0, 500) })
        .where(eq(emailOutbox.id, row.id))
        .catch(() => {});
      continue;
    }

    const spent =
      disposition.action === "abandon" ||
      row.attempts >= EMAIL_MAX_ATTEMPTS ||
      nextEmailAttemptDelayMs(row.attempts) === null;

    if (spent) {
      stats.abandoned += 1;
      await db
        .update(emailOutbox)
        .set({
          status: "abandoned",
          lastError: `${disposition.reason} (gave up after ${row.attempts} attempt(s))`.slice(0, 500),
        })
        .where(eq(emailOutbox.id, row.id))
        .catch(() => {});
      if (row.campaignSendId) {
        const { recordCampaignSendResult } = await import("./campaigns.js");
        await recordCampaignSendResult(row.campaignSendId, {
          kind: "failed",
          error: disposition.reason,
        }).catch(() => {});
      }
      console.error(
        `[email:outbox] abandoned #${row.id} (${row.category}) to ${row.toAddress} — ${disposition.reason}`,
      );
      continue;
    }

    stats.retrying += 1;
    const delay = nextEmailAttemptDelayMs(row.attempts) ?? 0;
    await db
      .update(emailOutbox)
      .set({
        status: "pending",
        nextAttemptAt: new Date(Date.now() + delay),
        claimedAt: null,
        lastError: disposition.reason.slice(0, 500),
      })
      .where(eq(emailOutbox.id, row.id))
      .catch(() => {});
  }

  console.log(
    `[email:outbox] drain: ${stats.claimed} claimed, ${stats.sent} sent, ${stats.retrying} retrying, ${stats.abandoned} abandoned, ${stats.blocked} blocked`,
  );
  return stats;
}

export async function pruneSentEmailOutbox(
  olderThanMs = EMAIL_SENT_RETENTION_MS,
): Promise<number> {
  const cutoff = new Date(Date.now() - olderThanMs);
  const deleted = await db
    .delete(emailOutbox)
    .where(and(eq(emailOutbox.status, "sent"), lte(emailOutbox.createdAt, cutoff)))
    .returning({ id: emailOutbox.id });
  return deleted.length;
}

export async function emailOutboxHealth(): Promise<{
  pending: number;
  sending: number;
  abandoned: number;
  blocked: number;
  oldestPendingAt: Date | null;
}> {
  const rows = await db
    .select({
      status: emailOutbox.status,
      n: sql<number>`count(*)::int`,
      oldest: sql<string | null>`min(${emailOutbox.createdAt})`,
    })
    .from(emailOutbox)
    .where(inArray(emailOutbox.status, ["pending", "sending", "abandoned", "blocked"]))
    .groupBy(emailOutbox.status);

  const byStatus = new Map(rows.map((r) => [r.status, r]));
  const oldestPending = byStatus.get("pending")?.oldest ?? null;
  const parsed = oldestPending === null ? null : new Date(oldestPending);

  return {
    pending: byStatus.get("pending")?.n ?? 0,
    sending: byStatus.get("sending")?.n ?? 0,
    abandoned: byStatus.get("abandoned")?.n ?? 0,
    blocked: byStatus.get("blocked")?.n ?? 0,
    oldestPendingAt: parsed && !Number.isNaN(parsed.getTime()) ? parsed : null,
  };
}

export async function retryAbandonedEmails(limit = 500): Promise<number> {
  const ids = await db
    .select({ id: emailOutbox.id })
    .from(emailOutbox)
    .where(or(eq(emailOutbox.status, "abandoned"), eq(emailOutbox.status, "blocked")))
    .limit(limit);
  if (ids.length === 0) return 0;

  await db
    .update(emailOutbox)
    .set({ status: "pending", attempts: 0, nextAttemptAt: new Date(), claimedAt: null })
    .where(
      inArray(
        emailOutbox.id,
        ids.map((r) => r.id),
      ),
    );
  return ids.length;
}

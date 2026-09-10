/**
 * The background pass that actually delivers email.
 * ─────────────────────────────────────────────────────────────────────────────
 * Scheduled through `scheduleCronJob`, which supplies the timeout guard and swallows
 * errors, so it cannot wedge the event loop or take the process down. It is never on
 * a request path.
 *
 * ── WHY THE CLAIM IS A SINGLE STATEMENT ──────────────────────────────────────
 *
 * `notifications/worker.ts` selects pending rows and then sends them, which is safe
 * only while exactly one pass is ever in flight. Two overlapping passes — a drain
 * that ran long, or a second instance — would both read the same rows and both send
 * them. For push that is a duplicate banner. For email it is a second copy of a debit
 * alert sitting permanently in the customer's inbox, which reads as a second debit.
 *
 * So rows are claimed with one `UPDATE … WHERE id IN (SELECT … FOR UPDATE SKIP
 * LOCKED) RETURNING *`. Postgres hands each row to exactly one claimant; a concurrent
 * pass skips what is already locked instead of waiting for it. The attempt is counted
 * in the same statement, so a row cannot be claimed without spending budget — the
 * alternative loses the count when the process dies mid-send and the row is retried
 * forever.
 */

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

/**
 * Take ownership of up to `limit` rows that are due.
 *
 * Two things are due: a `pending` row whose `next_attempt_at` has passed, and a
 * `sending` row whose claim has gone stale because the process that held it died.
 * Both are picked up here rather than by a separate reaper pass, so a row stranded by
 * a deploy is recovered by the very next drain instead of waiting for a second
 * schedule to notice it.
 */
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

  // `db.execute` returns driver-shaped results; normalise to the row array.
  const rows: any[] = Array.isArray(claimed) ? claimed : ((claimed as any)?.rows ?? []);
  return rows.map((row) => ({
    ...row,
    // Raw SQL returns snake_case; the rest of this module reads the Drizzle shape.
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

/** Send everything due. Never throws. */
export async function drainEmailOutbox(
  limit = EMAIL_OUTBOX_BATCH_SIZE,
): Promise<DrainStats> {
  const stats: DrainStats = { claimed: 0, sent: 0, retrying: 0, abandoned: 0, blocked: 0 };

  const due = await claimDue(limit);
  if (due.length === 0) return stats;
  stats.claimed = due.length;

  for (const row of due) {
    /*
     * ── The campaign delivery gate ─────────────────────────────────────────────
     *
     * Only for rows carrying a `campaign_send_id`. Two things happen here that cannot happen at
     * fan-out time:
     *
     *   1. Consent and suppression are re-checked AGAINST NOW. The audience was resolved when the
     *      campaign was created and a paced fan-out can take over an hour; in that window a customer
     *      may have unsubscribed or their address may have hard-bounced. This is the point of the
     *      check, not a redundancy — sending on the resolved snapshot is how somebody receives mail
     *      forty minutes after opting out of it.
     *
     *   2. The per-recipient unsubscribe headers are attached, because the token lives on the
     *      `email_sends` row rather than in the queue.
     *
     * A refusal is recorded on the send row and counted against the campaign, then the outbox row is
     * marked `blocked` — not `abandoned`. The distinction is the one `retry.ts` already draws:
     * `abandoned` means "a real customer was never told and that is a fault", while this is the guard
     * working correctly. Marking it abandoned would corrupt the one signal `abandoned` carries.
     */
    let campaignHeaders: Record<string, string> | null = null;
    /**
     * The per-recipient rendering, when this is a campaign row.
     *
     * The queue row holds the TEMPLATE — "Hi {{first_name}}," — because a paced fan-out can take over
     * an hour and the name should be resolved against the customer as they are at SEND time, not as
     * they were when the campaign was composed. `prepareCampaignDelivery` does the substitution, so
     * the worker only has to prefer its output over the stored columns.
     */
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

    /*
     * Resolved here rather than read from the row. A row queued while the From was
     * misconfigured is sent with the corrected identity, instead of replaying the
     * mistake that the operator has since fixed.
     */
    const result = await sendEmail({
      to: row.toAddress,
      /*
       * The campaign rendering wins where present. For every other row these are the stored values
       * unchanged, so nothing about transactional mail moves.
       */
      subject: campaignRendered?.subject ?? row.subject,
      html: campaignRendered?.html ?? row.html,
      /*
       * The stored plain-text alternative is dropped for a campaign row, because it would still carry
       * unresolved `{{first_name}}` while the HTML part had been merged — and a recipient whose client
       * prefers plain text would be the only one to see the raw tag. Better to let the provider derive
       * it from the merged HTML than to send a text part we know is wrong.
       */
      ...(row.textBody && !campaignRendered ? { text: row.textBody } : {}),
      from: row.fromAddress ?? emailConfig.transactionalFrom,
      /*
       * Only what the row actually asked for — no fallback to the support mailbox. This
       * used to default to `emailConfig.transactionalReplyTo`, which put support in the
       * Reply-To of every queued notification; see the note in `send.ts`. A row that
       * genuinely needs a reply address (support correspondence) stored one at enqueue
       * time, and that is still honoured.
       */
      ...(row.replyTo ? { replyTo: row.replyTo } : {}),
      /*
       * ── List-Unsubscribe, for broadcasts only ─────────────────────────────────
       *
       * Derived from the category rather than stored per row, because it is a property of the KIND
       * of mail, not of the message — every broadcast gets the same header and no transactional
       * email may ever get one. Deriving it also means no new outbox column, and no possibility of
       * a row carrying a stale unsubscribe address.
       *
       * ── NOW THE RFC 8058 ONE-CLICK PAIR, WHERE IT USED TO BE A mailto ALONE ───
       *
       * This carried only `<mailto:…>`, on the reasoning `emailLinkPolicy` gives for refusing every
       * product link: a customer trained to click "unsubscribe" in a PulsePay email is trained to
       * click a forged one.
       *
       * That reasoning does not survive contact with this particular header, for two reasons. First,
       * `List-Unsubscribe` is consumed by the mail CLIENT — Gmail's own "Unsubscribe" chip — so it
       * teaches no habit about links in message bodies at all. Second, Gmail and Yahoo honour
       * `List-Unsubscribe-Post` only with an https endpoint, and both now expect bulk senders to
       * offer working one-click. A mailto-only header is therefore a deliverability liability on a
       * sending reputation shared with password resets and debit alerts.
       *
       * The mailto stays alongside it, as RFC 8058 intends: clients that do not implement one-click
       * still have a route, and the two describe the same opt-out.
       *
       * The URL is per-recipient and signed. `row.userId` is required for it — a broadcast row always
       * has one — and without a signing key `broadcastUnsubscribeUrl` returns null and this degrades
       * to exactly the previous behaviour rather than emitting a link that 404s.
       *
       * Absolutely NOT applied to transactional mail. A `List-Unsubscribe` on a debit alert invites
       * a mail client to offer "block these messages" on the notice that a customer's money moved,
       * and some clients act on it without asking. `users.broadcastOptOutAt` silences announcements
       * and nothing else; this header has to match that promise exactly.
       */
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
      /*
       * A campaign row's headers come from `unsubscribeHeaders`, which returns the RFC 8058
       * one-click pair for an optional category and NOTHING for a required one — a mail client must
       * not be offered an unsubscribe control on a security notice. Placed after the broadcast
       * spread so a row can never carry both treatments.
       */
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
        /*
         * Counted here, and exactly once. `recordCampaignSendResult` claims the `queued → sent`
         * transition on the send row and only the winner increments the campaign — so a redelivered
         * job (a stale claim recovered by a later drain) finds the row already moved and increments
         * nothing. Without that claim the counters drift upward on every retry and a campaign reports
         * more sends than it had recipients.
         */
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

    /*
     * The attempt was already counted by the claim, so `row.attempts` is the total
     * INCLUDING this failure — which is exactly what `nextEmailAttemptDelayMs`
     * expects. Reading it from the returned row rather than recomputing is what keeps
     * the two in step.
     */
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
        /*
         * A campaign recipient whose retry budget is spent counts as FAILED, not as still pending.
         * Leaving it uncounted would stop `sent_count + failed_count` from ever reaching
         * `recipient_count`, so the campaign would sit in `sending` forever and never complete —
         * which reads as a stuck job rather than as the delivery failure it is.
         */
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

/**
 * Housekeeping: drop delivered rows once they are old enough to be uninteresting.
 *
 * Only `sent`. Abandoned and blocked rows stay — an abandoned row is the record of a
 * notification a customer never received, and deleting it destroys the only evidence
 * that would answer "I never got my KYC email" three weeks later.
 */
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

/** Queue depth by status, for the admin diagnostics. */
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
      /*
       * Typed as a string, because that is what comes back.
       *
       * A raw `sql<...>` expression is not mapped through a column's type — Drizzle
       * only does that for selected columns — so `min(created_at)` arrives as the
       * driver's own text form. Declaring it `sql<Date>` compiles, reads correctly and
       * is false at runtime: the caller gets a string that fails `instanceof Date` and
       * has no `.getTime()`. Converted explicitly below so the returned type is true.
       */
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

/**
 * Put abandoned rows back in the queue.
 *
 * For after an incident whose cause was ours — an unverified domain, a revoked key —
 * where the mail is still worth sending. Attempts are reset because the budget was
 * spent against a fault that no longer exists.
 */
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

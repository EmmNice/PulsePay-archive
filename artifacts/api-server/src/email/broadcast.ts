/**
 * Admin email broadcasts — compose, preview, and fan out without starving the outbox.
 *
 * ## The three things this has to get right
 *
 * 1. **A broadcast must not delay a debit alert.** The outbox is one FIFO queue drained 100 rows
 *    every 30 seconds, ordered by `next_attempt_at ASC`. Eight thousand rows enqueued for `now`
 *    would sit ahead of every transactional email queued for the next forty minutes. Batches are
 *    therefore stamped with increasing future timestamps, which paces the send AND — because
 *    transactional mail is always queued for `now` — leaves it sorting ahead of every batch still
 *    waiting. See `QueuedEmailInput.nextAttemptAt`.
 *
 * 2. **The preview count and the send must describe the same people.** A composer that previews
 *    8,000 and mails 6,200 because the rest have unverified addresses is worse than one that
 *    previews nothing: the operator reports a number to somebody. Both paths call
 *    `resolveAudience(filter, { mailableOnly: true })`, so the rule lives in one query.
 *
 * 3. **Exactly once per recipient.** `dedupeKey` is `broadcast:<id>:<userId>`, which is derived
 *    from the event exactly as `outbox.ts` requires. A retried request cannot double-mail anybody,
 *    and a fan-out that dies halfway can be re-run to finish the remainder.
 *
 * ## What this deliberately does not do
 *
 * No scheduling, no A/B, no open tracking, no per-recipient personalisation beyond the greeting.
 * Open tracking would need a pixel or a wrapped link, and both are the thing `emailLinkPolicy`
 * exists to refuse.
 */
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { emailBroadcasts, users } from "@workspace/db";
import { db } from "../db.js";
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

/**
 * The outbox category every broadcast row carries.
 *
 * One value, not one per campaign: `emailOutbox.category` is 48 characters and is used to answer
 * "did we stop sending X?" by kind. The campaign identity lives in the dedupe key and in
 * `email_broadcasts`, so encoding it here as well would make the column high-cardinality and
 * useless for the question it exists to answer. The worker also uses this exact value to decide
 * which rows get a `List-Unsubscribe` header.
 */
export const BROADCAST_CATEGORY = "admin_broadcast";

/** Subject and body limits, matched by the composer's own counters. */
export const BROADCAST_SUBJECT_MAX = 120;
export const BROADCAST_BODY_MAX = 5_000;

/**
 * How many recipients share one `next_attempt_at`, and how far apart the batches are placed.
 *
 * 50 and 30 seconds against a drain that takes 100 rows every 30 seconds. Deliberately HALF the
 * drain capacity: it leaves the other half of every tick for transactional mail, so a broadcast in
 * flight slows other email down rather than stopping it. At these numbers a 10,000-recipient
 * broadcast finishes in about 100 minutes, and no debit alert waits more than one tick behind it.
 *
 * Raising `BROADCAST_BATCH_SIZE` to 100 would fill every tick and reintroduce exactly the
 * starvation this is shaped to avoid.
 */
export const BROADCAST_BATCH_SIZE = 50;
export const BROADCAST_BATCH_INTERVAL_MS = 30_000;

export interface BroadcastDraft {
  subject: string;
  bodyText: string;
  filter: AudienceFilter;
}

/** Why a draft cannot be sent, or null when it can. */
export function validateBroadcast(draft: BroadcastDraft): string | null {
  const subject = draft.subject?.trim() ?? "";
  const bodyText = draft.bodyText?.trim() ?? "";

  if (!subject) return "A subject is required.";
  if (subject.length > BROADCAST_SUBJECT_MAX) {
    return `The subject is ${subject.length} characters; the maximum is ${BROADCAST_SUBJECT_MAX}.`;
  }
  /*
   * A newline in a subject is a header-injection attempt in every mail system ever written. The
   * provider would almost certainly reject or strip it, but "almost certainly" is not the standard
   * for something an administrator types and every customer receives.
   */
  if (/[\r\n]/.test(subject)) return "The subject cannot contain line breaks.";
  if (!bodyText) return "A message body is required.";
  if (bodyText.length > BROADCAST_BODY_MAX) {
    return `The message is ${bodyText.length} characters; the maximum is ${BROADCAST_BODY_MAX}.`;
  }
  /*
   * There is deliberately NO "body renders to nothing" check here.
   *
   * The obvious one — `broadcastBodyToHtml(bodyText).trim() === ""` — is unreachable: the
   * `!bodyText` guard above already rejects anything that trims to empty, and escaping never
   * removes content, it only makes markup visible. `<>` becomes `&lt;&gt;`, which is text.
   *
   * It was written, and the test for it failed by passing validation. Left out rather than left in
   * as a defensive no-op, because an unreachable guard reads as a rule and invites someone to
   * "fix" the branch by weakening the reachable check above it.
   */
  return validateAudience(draft.filter);
}

/** The address a customer emails to opt out. Support, not security — this is not a credential path. */
export function unsubscribeAddress(): string {
  return emailConfig.supportEmail ?? "support@pulsepay.com.ng";
}

/**
 * Render the announcement.
 *
 * `userId` is optional because PREVIEW has no recipient. With one, the footer carries that person's
 * signed one-click unsubscribe URL; without one it falls back to the support address, so the operator
 * previewing a draft sees a working control rather than a link belonging to nobody.
 *
 * This means the html is now rendered per recipient rather than once for the whole send. It is string
 * interpolation over a template already in memory — the cost is nothing next to the outbox row it is
 * attached to, and the alternative was a merge tag substituted into a shared body, which is one more
 * mechanism able to leave a `{{token}}` in a customer's inbox.
 */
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
  /** Recipients who will actually be mailed. */
  recipientCount: number;
  /** How many matched the filter but have opted out or have no usable address. */
  skippedCount: number;
  audienceDescription: string;
  scope: string;
}

/**
 * What this broadcast would do, without doing it.
 *
 * Reports the skipped count as its own number rather than folding it into the total. The gap
 * between "matched" and "mailable" is the thing an operator needs to see before pressing send —
 * a filter that matches 4,000 and can mail 90 is almost always a mistake in the filter, and it is
 * invisible if only one figure is shown.
 */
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
  /** Roughly how long the paced fan-out will take. */
  estimatedMinutes: number;
}

/**
 * Record the broadcast, then queue it in paced batches.
 *
 * ## Order of operations
 *
 * The `email_broadcasts` row is written FIRST and its id is what the dedupe keys are built from.
 * That ordering is load bearing: queueing before the record existed would produce outbox rows whose
 * `broadcast:<id>` key referenced nothing, so a partially-completed fan-out could not be identified,
 * finished or explained. The row is the campaign's identity, not a log of it.
 *
 * Recipients are then resolved WITH ids (not `countOnly`), which is the only place the full list is
 * materialised. `MAX_FILTERED_RECIPIENTS` in `audience.ts` caps that at 50,000 and refuses rather
 * than truncating.
 */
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
      createdBy: actor.id,
      createdByEmail: actor.email,
    })
    .returning({ id: emailBroadcasts.id });

  const broadcastId = row!.id;
  /*
   * Rendered per recipient inside the loop now, because the footer carries that person's own signed
   * unsubscribe URL. This variable held the one shared body.
   */

  /*
   * Recipient addresses, read once. `firstName` is fetched but deliberately NOT interpolated into
   * the body — the greeting would have to be built per recipient, which means rendering the HTML
   * 10,000 times and storing 10,000 near-identical copies in the outbox. Personalisation is not
   * worth that here, and a broadcast that opens "Dear Ada" while saying something addressed to
   * everybody reads worse than one that does not pretend.
   */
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

    /*
     * `batch + 1`, so even the FIRST batch is scheduled one interval out rather than for now.
     *
     * This looked like an off-by-one worth removing and it is the entire guarantee. With `batch`,
     * batch zero carries the timestamp of the moment Send was pressed — which is EARLIER than a
     * debit alert queued a second later, so the alert sorts behind 50 broadcast rows. A test
     * asserting "a transactional email queued afterwards is still sent first" caught it.
     *
     * Offsetting by one interval means every broadcast row is dated after any transactional mail
     * queued in the following 30 seconds, so the ordering property holds for the whole campaign
     * rather than all-but-the-first-batch. The cost is that an announcement starts arriving 30
     * seconds later, which is nothing; the benefit is that "a broadcast never delays a receipt" is
     * true without qualification.
     */
    const batch = Math.floor(i / BROADCAST_BATCH_SIZE);
    const nextAttemptAt = new Date(startedAt + (batch + 1) * BROADCAST_BATCH_INTERVAL_MS);

    const outcome = await queueEmail({
      // Derived from the campaign and the person — never from a clock. See outbox.ts.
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

  // `+ 1` for the deliberate one-interval head start described at the stamping site above.
  const batches = Math.ceil(Math.max(recipients.length, 1) / BROADCAST_BATCH_SIZE) + 1;
  const estimatedMinutes = Math.ceil((batches * BROADCAST_BATCH_INTERVAL_MS) / 60_000);

  await db
    .update(emailBroadcasts)
    .set({
      queuedCount,
      /*
       * `queued`, not `sent`. Every row is in the outbox; none has necessarily been accepted by the
       * provider yet, and the worker owns that. Marking it `sent` here would be the same lie the
       * bill screens used to tell — reporting a handover as a delivery.
       */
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

/** Past broadcasts, newest first, with live delivery counts from the outbox. */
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

/**
 * Record that a customer no longer wants announcements.
 *
 * Idempotent, and keeps the FIRST opt-out timestamp: `WHERE broadcast_opt_out_at IS NULL` means a
 * second request does not move the date. That matters because the date is the evidence — a
 * complaint that says "I unsubscribed in March and got one in April" is answered by comparing the
 * stored timestamp with the broadcast's, and an opt-out that refreshed itself on every request
 * would destroy exactly the fact being asked about.
 */
export async function optOutOfBroadcasts(userId: string): Promise<{ changed: boolean }> {
  const updated = await db
    .update(users)
    .set({ broadcastOptOutAt: new Date() })
    .where(and(eq(users.id, userId), isNull(users.broadcastOptOutAt)))
    .returning({ id: users.id });
  return { changed: updated.length > 0 };
}

/** Undo an opt-out, for a customer who asks to start receiving announcements again. */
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

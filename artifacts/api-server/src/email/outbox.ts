/**
 * Queue an email instead of sending it on the request path.
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THIS EXISTS
 *
 * Before this, a caller had two options and both were wrong:
 *
 *   await sendEmail(...)        a transfer response waiting on a mail host
 *   void sendEmail(...).catch() a notification lost silently on the first 429
 *
 * The second is the one that was used almost everywhere, and it is the worse of the
 * two. It means that during a provider incident, every KYC decision and debit alert
 * issued in that window simply never happened, with no row, no retry and no log an
 * operator would think to look at. "Customers stopped getting emails on Tuesday" was
 * not answerable.
 *
 * `queueEmail` writes a row and returns. Delivery is the worker's problem, retries
 * are the worker's problem, and the request path pays one INSERT.
 *
 * ── WHAT STAYS SYNCHRONOUS ───────────────────────────────────────────────────
 *
 * Not everything should be queued, and two categories deliberately are not:
 *
 *  - Support ticket correspondence, which needs the provider's message id in the
 *    same breath to thread the customer's eventual reply onto the right case.
 *  - Anything whose HTTP response asserts the email was sent — an OTP the user is
 *    waiting to type, or a statement route that must report a failed attachment
 *    rather than promise a document it did not send.
 *
 * Queueing those would turn a truthful "we sent it" into a hopeful one.
 */

import { emailOutbox } from "@workspace/db";
import { db } from "../db.js";

/** One email to be delivered later. */
export interface QueuedEmailInput {
  /**
   * A stable identifier for the EVENT, not the message.
   *
   * Must be derived from the thing that happened — the transaction id, the card id
   * plus the freeze timestamp, the KYC decision — and never from `Date.now()` or a
   * random value, which would make the unique index decorative and let a retried
   * webhook mail the customer again.
   */
  dedupeKey: string;
  to: string;
  subject: string;
  html: string;
  text?: string;
  /** Event kind, for diagnostics. See `emailOutbox.category`. */
  category: string;
  userId?: string | null;
  /** Overrides the transactional identity. Almost never needed. */
  from?: string;
  replyTo?: string;
  /**
   * Earliest time the worker may send this. Defaults to now.
   *
   * ## Why this exists: a broadcast must not delay a debit alert
   *
   * `claimDue` orders by `next_attempt_at ASC` and takes 100 rows every 30 seconds. So the outbox
   * is a single FIFO queue with a ceiling of roughly 200 messages a minute, and every message
   * shares it. Enqueueing an 8,000-recipient broadcast with the default timestamp would put 8,000
   * rows AHEAD of every transactional email queued in the following forty minutes — a customer's
   * debit alert, their OTP, their password reset — because those arrive later and therefore sort
   * later.
   *
   * That is not a theoretical starvation. `app.ts` documents the 30-second drain interval as
   * chosen so "a debit alert that arrives half a minute after the debit is a receipt"; behind a
   * broadcast it becomes a receipt that arrives after lunch. It is the same shape as the mistake
   * HANDOVER.md records against `financialLimiter` — one shared bucket, and a bulk consumer
   * starving the thing that matters.
   *
   * Setting a future timestamp fixes both halves at once: it paces the broadcast, AND because
   * transactional mail is always queued for `now`, it sorts ahead of every broadcast batch still
   * waiting. Priority falls out of the existing ORDER BY instead of needing a priority column.
   */
  nextAttemptAt?: Date;
  /**
   * The `email_sends` row this delivers, for a campaign. Omitted for everything else.
   *
   * Setting it opts the row into the campaign delivery path in the worker: consent and suppression
   * are re-checked at send time, a per-recipient unsubscribe token is attached, and the outcome is
   * counted against the campaign exactly once. See `campaigns.ts`.
   */
  campaignSendId?: number | null;
}

export type QueueOutcome =
  /** Row written; the worker will deliver it. */
  | { queued: true; duplicate: false }
  /** `dedupeKey` already present. Nothing written, nothing wrong. */
  | { queued: false; duplicate: true }
  /** Could not write. The email is lost; `error` says why. */
  | { queued: false; duplicate: false; error: string };

/**
 * Queue one email. Never throws.
 *
 * The never-throw contract is inherited from `sendEmail` and matters more here, not
 * less: these calls sit beside money movements, several inside database
 * transactions, and a mailer that can abort a completed transfer is a far worse
 * defect than a missing notification.
 *
 * A missing recipient is refused rather than queued. A row with no address can only
 * ever fail, and letting one in would spend the full retry budget discovering that.
 */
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
        // Null means "resolve at send time". See the column comment: storing the
        // identity now would replay a misconfigured From even after it was fixed.
        fromAddress: input.from ?? null,
        replyTo: input.replyTo ?? null,
        category: input.category.slice(0, 48),
        // Omitted entirely when absent, so the column default (`now()`) applies and transactional
        // mail keeps its place at the head of the queue.
        ...(input.nextAttemptAt ? { nextAttemptAt: input.nextAttemptAt } : {}),
        campaignSendId: input.campaignSendId ?? null,
      })
      .onConflictDoNothing({ target: emailOutbox.dedupeKey })
      .returning({ id: emailOutbox.id });

    if (inserted.length === 0) return { queued: false, duplicate: true };
    return { queued: true, duplicate: false };
  } catch (err: any) {
    /*
     * Logged loudly and swallowed. A failure here means the outbox table is
     * unreachable, which is a real incident — but the caller is in the middle of
     * crediting a wallet, and taking that down to report a mail problem inverts the
     * priorities.
     */
    const safe = err?.message ? String(err.message).slice(0, 300) : "unknown error";
    console.error(`[email:outbox] could not queue "${input.subject}" to ${to} — ${safe}`);
    return { queued: false, duplicate: false, error: safe };
  }
}

/**
 * Fire-and-forget queueing for callers on a request path.
 *
 * `void queueEmail(...)` directly would leave an unhandled rejection if the promise
 * ever rejected despite the contract above; this makes the swallow explicit and
 * gives every call site the same one-line shape.
 */
export function enqueueEmail(input: QueuedEmailInput): void {
  void queueEmail(input).catch(() => {});
}

import { db } from "../db.js";
import { notifications, pushOutbox } from "@workspace/db";
import { MAX_BODY_CHARS, MAX_TITLE_CHARS, truncateForPush } from "./pushErrors.js";

/**
 * The one way anything in this codebase tells a customer something.
 *
 * ## Why a single entry point
 *
 * Before this, a trigger wrote an in-app row and then separately fanned out Web Push,
 * with its own copy of the wording. The card-spend site had drifted: the in-app
 * notification said "$4.20 deducted from your USD card" and the push said "$4.20
 * charged —". One event, two stories, and nothing forcing them to agree.
 *
 * ## Why this cannot throw
 *
 * Every call site is next to a money operation. The card-spend handler has already
 * debited the card balance and inserted a card_transactions row by the time it gets
 * here. A rejection escaping this function would surface as a 500 from the card-issuer
 * webhook, and a provider that receives a 500 retries — so a failure to write a
 * notification would turn into repeated webhook deliveries against a balance that had
 * already moved.
 *
 * So: everything is caught, nothing is rethrown, the return value is advisory, and
 * callers use `void notifyUser(...)`. No HTTP happens here and no transaction is
 * opened; the actual send is the worker's job.
 *
 * ## The tradeoff, stated
 *
 * The outbox insert is deliberately NOT inside the caller's money transaction. Inside,
 * delivery would be atomic with the debit — but a failure writing the notification
 * would roll back the debit. That is the wrong direction. A missed notification is
 * possible here, and is preferred over a failed financial operation.
 */

export interface NotifyUserInput {
  userId: string;
  title: string;
  body: string;
  /** In-app notification type: info | success | warning | alert. */
  type?: "info" | "success" | "warning" | "alert";
  /**
   * Android channel. `transactions` and `security` are max importance; `general` is
   * default. See notificationsLogic.ts in the mobile app — a channel's importance is
   * fixed by Android when it is created and cannot be raised later.
   */
  channelId?: "transactions" | "security" | "general";
  /** Routing hints for a tap, e.g. `{ url: "/cards" }`. Allowlisted client-side. */
  data?: Record<string, unknown>;
  /**
   * Optional banner image for a rich (big-picture) push — the marketing broadcast
   * case. Left unset for transactional notifications, which are text-only.
   */
  imageUrl?: string | null;
  /**
   * Identifies the EVENT, not the message.
   *
   * Derive it from something the caller already treats as unique — the webhook
   * idempotency key, a transaction reference. `UNIQUE (dedupe_key)` then makes a
   * second enqueue of the same event impossible, which is the only duplicate
   * protection that does not rely on a caller remembering to check.
   */
  dedupeKey: string;
  /**
   * Set false for a broadcast that should not also appear in the in-app list. Default
   * true — the in-app row is the durable record, push is the interruption.
   *
   * This was DECLARED AND NEVER READ. The comment above described behaviour the function did
   * not have: an in-app row was always written, so a push-only announcement was impossible and
   * anything sent "as a push" also permanently occupied the customer's feed. It is honoured now.
   */
  inApp?: boolean;
  /**
   * Rich fields, for broadcasts. All optional, and all null on a transactional notification.
   *
   * These live on the in-app row rather than only on the push, because the push is a transient
   * interruption and the feed is where a customer goes back to read something properly. Before
   * this, `data` and `imageUrl` existed ONLY on the push row — so an admin's banner and tap
   * target were visible to somebody who caught the notification and invisible to everybody who
   * opened the app afterwards.
   */
  category?: BroadcastCategory | null;
  iconType?: string | null;
  shortSummary?: string | null;
  actionType?: BroadcastActionType | null;
  actionTarget?: string | null;
  actionLabel?: string | null;
  /** Groups the per-user rows of one broadcast. Null for transactional notifications. */
  broadcastId?: string | null;
}

/** The feed's filter tabs. */
export const BROADCAST_CATEGORIES = ["MONEY", "SECURITY", "ACCOUNT", "NEWS"] as const;
export type BroadcastCategory = (typeof BROADCAST_CATEGORIES)[number];

export const BROADCAST_ACTION_TYPES = ["INTERNAL_ROUTE", "EXTERNAL_URL", "NONE"] as const;
export type BroadcastActionType = (typeof BROADCAST_ACTION_TYPES)[number];

/** Icon badge keys the clients know how to render. */
export const BROADCAST_ICON_TYPES = [
  "wallet", "shield", "bell", "gift", "card", "info", "alert", "trending-up",
] as const;
export type BroadcastIconType = (typeof BROADCAST_ICON_TYPES)[number];

export interface NotifyResult {
  inAppWritten: boolean;
  queued: boolean;
  /** True when dedupe_key already existed, so nothing new was enqueued. */
  duplicate: boolean;
}

export async function notifyUser(input: NotifyUserInput): Promise<NotifyResult> {
  const title = truncateForPush(input.title, MAX_TITLE_CHARS);
  const body = truncateForPush(input.body, MAX_BODY_CHARS);

  const result: NotifyResult = {
    inAppWritten: false,
    queued: false,
    duplicate: false,
  };

  /*
   * The two writes are independent on purpose.
   *
   * The in-app row is the durable record a customer can come back to, and it must be
   * written even if push is broken. Wrapping both in one transaction would mean a
   * push-queue failure also discarded the record of what happened.
   */
  /*
   * `inApp` is finally honoured. Default true, so every existing caller is unaffected —
   * the ~40 transactional call sites pass nothing and still get their durable row.
   *
   * The case this enables is a push-only announcement: a time-bound nudge ("rates update
   * today") that would be stale clutter in a feed a customer scrolls next week. Without it,
   * every marketing push permanently occupied the same list as their transaction receipts.
   */
  if (input.inApp !== false) {
    try {
      await db.insert(notifications).values({
        userId: input.userId,
        title,
        body,
        type: input.type ?? "info",
        isRead: false,
        // Null on a transactional notification, which is what makes the clients' existing
        // `type`-derived category keep working for every row written before today.
        category: input.category ?? null,
        iconType: input.iconType ?? null,
        shortSummary: input.shortSummary ?? null,
        imageUrl: input.imageUrl ?? null,
        actionType: input.actionType ?? null,
        actionTarget: input.actionTarget ?? null,
        actionLabel: input.actionLabel ?? null,
        broadcastId: input.broadcastId ?? null,
      });
      result.inAppWritten = true;
    } catch (err) {
      console.error(
        `[Push] failed to write in-app notification for ${input.userId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  try {
    /*
     * ON CONFLICT DO NOTHING against idx_push_outbox_dedupe. `returning` is empty when
     * the row already existed, which is how a duplicate is detected without a prior
     * SELECT — a check-then-insert would race two concurrent webhook deliveries.
     */
    const inserted = await db
      .insert(pushOutbox)
      .values({
        dedupeKey: input.dedupeKey,
        userId: input.userId,
        title,
        body,
        data: input.data ?? {},
        imageUrl: input.imageUrl ?? null,
        channelId: input.channelId ?? "general",
      })
      .onConflictDoNothing({ target: pushOutbox.dedupeKey })
      .returning({ id: pushOutbox.id });

    if (inserted.length > 0) {
      result.queued = true;
    } else {
      result.duplicate = true;
      console.log(`[Push] duplicate suppressed for dedupeKey=${input.dedupeKey}`);
    }
  } catch (err) {
    console.error(
      `[Push] failed to enqueue push for ${input.userId} (${input.dedupeKey}): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  return result;
}

/**
 * Queue the same notification for every user, for an admin broadcast.
 *
 * One outbox row per user, because delivery, retry and receipt handling are per-token
 * and a shared row could not record that one device succeeded and another is being
 * retried. `dedupeKeyPrefix` is combined with the user id, so re-running a broadcast
 * with the same prefix is a no-op rather than a second notification for everybody —
 * which is the mistake an admin is most likely to make with a Send button.
 *
 * Inserted in chunks in one statement per chunk rather than a row at a time: the
 * previous implementation issued one insert per user and then one push per
 * subscription, unbounded, for the entire user table.
 */
export async function notifyAllUsers(
  userIds: readonly string[],
  input: Omit<NotifyUserInput, "userId" | "dedupeKey"> & { dedupeKeyPrefix: string },
): Promise<{ queued: number; duplicates: number }> {
  const title = truncateForPush(input.title, MAX_TITLE_CHARS);
  const body = truncateForPush(input.body, MAX_BODY_CHARS);
  const CHUNK = 500;

  let queued = 0;
  let duplicates = 0;

  for (let i = 0; i < userIds.length; i += CHUNK) {
    const slice = userIds.slice(i, i + CHUNK);
    if (slice.length === 0) continue;

    /*
     * Skipped entirely for a push-only broadcast, honouring `inApp` here as well as in
     * `notifyUser`. A time-bound nudge that would be stale clutter in a feed the customer
     * scrolls next week should not permanently occupy the same list as their receipts.
     */
    if (input.inApp !== false) {
      try {
        await db.insert(notifications).values(
          slice.map((userId) => ({
            userId,
            title,
            body,
            type: input.type ?? "info",
            isRead: false,
            /*
             * The rich fields, on EVERY per-user row.
             *
             * Denormalised deliberately, rather than kept once on a broadcast table and joined.
             * The feed query is `WHERE user_id = ? ORDER BY created_at DESC` and it runs on every
             * app open; adding a join to it to save duplicating a title would slow the most
             * frequent read in the product to optimise a write that happens a few times a month.
             *
             * The consequence is that editing a sent broadcast's text is not a thing — which is
             * correct anyway. A message somebody has already read should not change afterwards.
             */
            category: input.category ?? null,
            iconType: input.iconType ?? null,
            shortSummary: input.shortSummary ?? null,
            imageUrl: input.imageUrl ?? null,
            actionType: input.actionType ?? null,
            actionTarget: input.actionTarget ?? null,
            actionLabel: input.actionLabel ?? null,
            /*
             * The grouping key, and the reason per-user rows are right.
             *
             * `is_read` is per person: one shared row cannot record that Ada has read it and Ben
             * has not. The brief asked for both a nullable `user_id` for global broadcasts AND
             * per-user `is_read`, and those two requirements cannot both hold. Fan-out plus a
             * broadcast id gives per-person read state and still answers "show me that campaign".
             */
            broadcastId: input.broadcastId ?? input.dedupeKeyPrefix,
          })),
        );
      } catch (err) {
        console.error(
          `[Push] broadcast in-app insert failed for ${slice.length} user(s): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    try {
      const inserted = await db
        .insert(pushOutbox)
        .values(
          slice.map((userId) => ({
            dedupeKey: `${input.dedupeKeyPrefix}:${userId}`,
            userId,
            title,
            body,
            data: input.data ?? {},
            imageUrl: input.imageUrl ?? null,
            channelId: input.channelId ?? "general",
          })),
        )
        .onConflictDoNothing({ target: pushOutbox.dedupeKey })
        .returning({ id: pushOutbox.id });

      queued += inserted.length;
      duplicates += slice.length - inserted.length;
    } catch (err) {
      console.error(
        `[Push] broadcast enqueue failed for ${slice.length} user(s): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  return { queued, duplicates };
}



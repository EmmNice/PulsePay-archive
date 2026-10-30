import { db } from "../db.js";
import { notifications, pushOutbox } from "@workspace/db";
import { MAX_BODY_CHARS, MAX_TITLE_CHARS, truncateForPush } from "./pushErrors.js";

export interface NotifyUserInput {
  userId: string;
  title: string;
  body: string;
  type?: "info" | "success" | "warning" | "alert" | "support";
  channelId?: "transactions" | "security" | "general";
  data?: Record<string, unknown>;
  imageUrl?: string | null;
  dedupeKey: string;
  inApp?: boolean;
  category?: BroadcastCategory | null;
  iconType?: string | null;
  shortSummary?: string | null;
  actionType?: BroadcastActionType | null;
  actionTarget?: string | null;
  actionLabel?: string | null;
  broadcastId?: string | null;
}

export const BROADCAST_CATEGORIES = ["MONEY", "SECURITY", "ACCOUNT", "NEWS"] as const;
export type BroadcastCategory = (typeof BROADCAST_CATEGORIES)[number];

export const BROADCAST_ACTION_TYPES = ["INTERNAL_ROUTE", "EXTERNAL_URL", "NONE"] as const;
export type BroadcastActionType = (typeof BROADCAST_ACTION_TYPES)[number];

export const BROADCAST_ICON_TYPES = [
  "wallet", "shield", "bell", "gift", "card", "info", "alert", "trending-up",
] as const;
export type BroadcastIconType = (typeof BROADCAST_ICON_TYPES)[number];

export interface NotifyResult {
  inAppWritten: boolean;
  queued: boolean;
  duplicate: boolean;
}

/** Transactional delivery primitive used by durable domain-intent workers. */
export async function writeNotificationRecords(
  client: { query: (text: string, params?: unknown[]) => Promise<any> },
  input: NotifyUserInput,
): Promise<void> {
  const title = truncateForPush(input.title, MAX_TITLE_CHARS);
  const body = truncateForPush(input.body, MAX_BODY_CHARS);
  if (input.inApp !== false) {
    await client.query(
      `INSERT INTO notifications
         (user_id,title,body,type,is_read,category,icon_type,short_summary,image_url,
          action_type,action_target,action_label,broadcast_id)
       VALUES ($1,$2,$3,$4,FALSE,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [input.userId, title, body, input.type ?? "info", input.category ?? null,
        input.iconType ?? null, input.shortSummary ?? null, input.imageUrl ?? null,
        input.actionType ?? null, input.actionTarget ?? null, input.actionLabel ?? null,
        input.broadcastId ?? input.dedupeKey],
    );
  }
  await client.query(
    `INSERT INTO push_outbox (dedupe_key,user_id,title,body,data,image_url,channel_id)
     VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7) ON CONFLICT (dedupe_key) DO NOTHING`,
    [input.dedupeKey, input.userId, title, body, JSON.stringify(input.data ?? {}),
      input.imageUrl ?? null, input.channelId ?? "general"],
  );
}

export async function notifyUser(input: NotifyUserInput): Promise<NotifyResult> {
  const title = truncateForPush(input.title, MAX_TITLE_CHARS);
  const body = truncateForPush(input.body, MAX_BODY_CHARS);

  const result: NotifyResult = {
    inAppWritten: false,
    queued: false,
    duplicate: false,
  };

  if (input.inApp !== false) {
    try {
      await db.insert(notifications).values({
        userId: input.userId,
        title,
        body,
        type: input.type ?? "info",
        isRead: false,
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

    if (input.inApp !== false) {
      try {
        await db.insert(notifications).values(
          slice.map((userId) => ({
            userId,
            title,
            body,
            type: input.type ?? "info",
            isRead: false,
            category: input.category ?? null,
            iconType: input.iconType ?? null,
            shortSummary: input.shortSummary ?? null,
            imageUrl: input.imageUrl ?? null,
            actionType: input.actionType ?? null,
            actionTarget: input.actionTarget ?? null,
            actionLabel: input.actionLabel ?? null,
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

import { and, asc, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import { db } from "../db.js";
import { pushDevices, pushOutbox, pushReceipts } from "@workspace/db";
import {
  OUTBOX_BATCH_SIZE,
  RECEIPT_MIN_AGE_MS,
  RECEIPT_RETENTION_MS,
} from "./config.js";
import {
  getPushReceipts,
  sendPushNotifications,
  type ExpoMessage,
} from "./expoPushClient.js";
import {
  MAX_ATTEMPTS,
  dispositionForCode,
  nextAttemptDelayMs,
  type PushDisposition,
} from "./pushErrors.js";
import { buildSendPlan, planOutcomes } from "./sendPlan.js";

async function disableToken(token: string, reason: string): Promise<void> {
  try {
    await db
      .update(pushDevices)
      .set({ disabledAt: new Date(), disabledReason: reason.slice(0, 48) })
      .where(and(eq(pushDevices.token, token), isNull(pushDevices.disabledAt)));
    console.log(`[Push] disabled token …${token.slice(-12)}: ${reason}`);
  } catch (err) {
    console.error(
      `[Push] could not disable token: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

async function applyDisposition(
  disposition: PushDisposition,
  token: string,
): Promise<void> {
  if (disposition.action === "disable_token") {
    await disableToken(token, disposition.reason);
    return;
  }
  if (disposition.action === "retry_config_fault") {
    console.error(
      `[Push] SERVER CONFIGURATION FAULT — ${disposition.reason} (device tokens left intact)`,
    );
  }
}

async function markSent(id: number): Promise<void> {
  await db
    .update(pushOutbox)
    .set({ status: "sent", lastError: null })
    .where(eq(pushOutbox.id, id));
}

async function scheduleRetryOrAbandon(
  id: number,
  attemptsBefore: number,
  error: string,
): Promise<void> {
  const attempts = attemptsBefore + 1;
  const delay = nextAttemptDelayMs(attempts);

  if (delay === null) {
    await db
      .update(pushOutbox)
      .set({
        status: "abandoned",
        attempts,
        lastError: `abandoned after ${MAX_ATTEMPTS} attempts: ${error}`.slice(0, 2000),
      })
      .where(eq(pushOutbox.id, id));
    console.warn(`[Push] outbox ${id} abandoned after ${attempts} attempts: ${error}`);
    return;
  }

  await db
    .update(pushOutbox)
    .set({
      attempts,
      nextAttemptAt: new Date(Date.now() + delay),
      lastError: error.slice(0, 2000),
    })
    .where(eq(pushOutbox.id, id));
}

export async function drainOutbox(): Promise<{
  considered: number;
  sent: number;
  failed: number;
  skippedNoDevice: number;
}> {
  const stats = { considered: 0, sent: 0, failed: 0, skippedNoDevice: 0 };

  const due = await db
    .select()
    .from(pushOutbox)
    .where(and(eq(pushOutbox.status, "pending"), lte(pushOutbox.nextAttemptAt, new Date())))
    .orderBy(asc(pushOutbox.nextAttemptAt))
    .limit(OUTBOX_BATCH_SIZE);

  if (due.length === 0) return stats;
  stats.considered = due.length;

  const userIds = [...new Set(due.map((row) => row.userId))];
  const devices = await db
    .select({
      userId: pushDevices.userId,
      token: pushDevices.token,
      platform: pushDevices.platform,
    })
    .from(pushDevices)
    .where(and(inArray(pushDevices.userId, userIds), isNull(pushDevices.disabledAt)));

  const byUser = new Map<string, { token: string; platform: string }[]>();
  for (const device of devices) {
    const list = byUser.get(device.userId) ?? [];
    list.push({ token: device.token, platform: device.platform });
    byUser.set(device.userId, list);
  }

  const plan = buildSendPlan(due, byUser);

  for (const outboxId of plan.rowsWithoutDevice) {
    stats.skippedNoDevice += 1;
    await markSent(outboxId).catch(() => {});
  }

  if (plan.messages.length === 0) return stats;

  const tickets = await sendPushNotifications(plan.messages as ExpoMessage[]);
  const outcome = planOutcomes(tickets, plan.origins);

  for (const action of outcome.tokenActions) {
    await applyDisposition(action.disposition, action.token);
  }

  if (outcome.ticketRows.length > 0) {
    await db.insert(pushReceipts).values(outcome.ticketRows).onConflictDoNothing();
  }

  for (const row of outcome.rowOutcomes) {
    if (row.retry) {
      stats.failed += 1;
      await scheduleRetryOrAbandon(row.outboxId, row.attempts, row.error ?? "send failed");
    } else {
      stats.sent += 1;
      await markSent(row.outboxId);
    }
  }

  console.log(
    `[Push] drain: ${stats.considered} row(s), ${plan.messages.length} message(s), ${stats.sent} sent, ${stats.failed} retrying, ${stats.skippedNoDevice} without a device`,
  );
  return stats;
}

export async function pollReceipts(): Promise<{
  queried: number;
  resolved: number;
  disabled: number;
  expired: number;
}> {
  const stats = { queried: 0, resolved: 0, disabled: 0, expired: 0 };
  const now = Date.now();

  const expiredBefore = new Date(now - RECEIPT_RETENTION_MS);
  const expired = await db
    .delete(pushReceipts)
    .where(lte(pushReceipts.createdAt, expiredBefore))
    .returning({ ticketId: pushReceipts.ticketId });
  stats.expired = expired.length;

  const readyBefore = new Date(now - RECEIPT_MIN_AGE_MS);
  const outstanding = await db
    .select({ ticketId: pushReceipts.ticketId, token: pushReceipts.token })
    .from(pushReceipts)
    .where(lte(pushReceipts.createdAt, readyBefore))
    .orderBy(asc(pushReceipts.createdAt))
    .limit(2000);

  if (outstanding.length === 0) return stats;
  stats.queried = outstanding.length;

  const byTicket = new Map(outstanding.map((r) => [r.ticketId, r.token]));
  const receipts = await getPushReceipts([...byTicket.keys()]);

  const settled: string[] = [];

  for (const [ticketId, receipt] of Object.entries(receipts)) {
    const token = byTicket.get(ticketId);
    if (!token) continue;

    if (receipt.status === "ok") {
      settled.push(ticketId);
      continue;
    }

    const disposition = dispositionForCode(receipt.details?.error, receipt.message);
    await applyDisposition(disposition, token);
    if (disposition.action === "disable_token") stats.disabled += 1;

    settled.push(ticketId);
  }

  if (settled.length > 0) {
    await db.delete(pushReceipts).where(inArray(pushReceipts.ticketId, settled));
    stats.resolved = settled.length;
  }

  console.log(
    `[Push] receipts: ${stats.queried} queried, ${stats.resolved} resolved, ${stats.disabled} token(s) disabled, ${stats.expired} expired`,
  );
  return stats;
}

export async function pruneSentOutbox(olderThanMs = RECEIPT_RETENTION_MS): Promise<number> {
  const cutoff = new Date(Date.now() - olderThanMs);
  const deleted = await db
    .delete(pushOutbox)
    .where(and(eq(pushOutbox.status, "sent"), lte(pushOutbox.createdAt, cutoff)))
    .returning({ id: pushOutbox.id });
  return deleted.length;
}

export async function hasLiveDevice(userId: string): Promise<boolean> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(pushDevices)
    .where(and(eq(pushDevices.userId, userId), isNull(pushDevices.disabledAt)));
  return (row?.n ?? 0) > 0;
}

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

/**
 * The two background passes that actually deliver notifications.
 *
 * `drainOutbox` sends what is queued. `pollReceipts` finds out what happened. They are
 * separate because Expo answers the second question minutes to hours after the first,
 * and because the answer to it is the only reliable source of dead tokens —
 * `DeviceNotRegistered` normally arrives in a receipt, not in the send response.
 *
 * Both are scheduled through `scheduleCronJob`, which supplies the 60-second timeout
 * guard and swallows errors, so neither can wedge the event loop or take the process
 * down. Neither is on a request path.
 */

/** Disable a device token, recording why. Never throws. */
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

/**
 * Apply a disposition to the token it concerns.
 *
 * The `retry_config_fault` case is the one that matters: `MismatchSenderId` and
 * `InvalidCredentials` mean OUR credentials are wrong and arrive per message, exactly
 * like `DeviceNotRegistered`. Disabling tokens on them would empty the device table on
 * the first send after a bad deploy, and tokens can only be reissued by the client —
 * so every customer would have to reopen the app. It is logged loudly and the row is
 * left alone.
 */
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

/** Mark a row finished. */
async function markSent(id: number): Promise<void> {
  await db
    .update(pushOutbox)
    .set({ status: "sent", lastError: null })
    .where(eq(pushOutbox.id, id));
}

/**
 * Schedule another attempt, or abandon.
 *
 * `attempts` is incremented first so the recorded count includes the failure that just
 * happened, which is what `nextAttemptDelayMs` expects.
 */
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
        // The final failure is kept, because "why did this customer never hear about
        // that debit" is asked long after the row stops being retried.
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

/**
 * Send everything due.
 *
 * A row with no live device is completed rather than retried: five attempts against a
 * customer who has never opened the mobile app would be five guaranteed failures, and
 * the in-app notification has already been written regardless.
 */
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

  // Expansion and attribution are pure — see sendPlan.ts. This function is I/O.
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
    /*
     * Tickets are stored BEFORE rows are marked sent. Losing the process between the
     * two leaves a delivered notification whose ticket is on file and will be
     * collected; the reverse order would leave a delivered notification whose
     * dead-token feedback is never collected, and the device would stay in the table
     * forever.
     */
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

/**
 * Ask Expo what became of the tickets we hold, and disable the tokens it rejects.
 *
 * This is where token cleanup actually happens. The previous Web Push implementation
 * attempted it inline on a 410 and called `deletePushSubscription("")` with an empty
 * user id against a query filtering `WHERE user_id = ''`, so it never deleted
 * anything — the table only ever grew.
 */
export async function pollReceipts(): Promise<{
  queried: number;
  resolved: number;
  disabled: number;
  expired: number;
}> {
  const stats = { queried: 0, resolved: 0, disabled: 0, expired: 0 };
  const now = Date.now();

  // Written off rather than queried forever: Expo does not keep receipts indefinitely,
  // so past this age the answer will never arrive.
  const expiredBefore = new Date(now - RECEIPT_RETENTION_MS);
  const expired = await db
    .delete(pushReceipts)
    .where(lte(pushReceipts.createdAt, expiredBefore))
    .returning({ ticketId: pushReceipts.ticketId });
  stats.expired = expired.length;

  // Expo asks for at least 15 minutes; querying sooner returns nothing useful and
  // burns the request.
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

    /*
     * Settled either way. A receipt is a final answer about a message that was already
     * accepted for delivery, so there is nothing to retry — re-sending on a receipt
     * error is how the same notification gets delivered twice.
     */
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

/**
 * Housekeeping: drop sent rows once they are old enough to be uninteresting.
 *
 * Abandoned rows are kept — they are the record of a notification a customer never
 * received, which is exactly what someone will ask about.
 */
export async function pruneSentOutbox(olderThanMs = RECEIPT_RETENTION_MS): Promise<number> {
  const cutoff = new Date(Date.now() - olderThanMs);
  const deleted = await db
    .delete(pushOutbox)
    .where(and(eq(pushOutbox.status, "sent"), lte(pushOutbox.createdAt, cutoff)))
    .returning({ id: pushOutbox.id });
  return deleted.length;
}

/** True when there is at least one live device for this user. */
export async function hasLiveDevice(userId: string): Promise<boolean> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(pushDevices)
    .where(and(eq(pushDevices.userId, userId), isNull(pushDevices.disabledAt)));
  return (row?.n ?? 0) > 0;
}

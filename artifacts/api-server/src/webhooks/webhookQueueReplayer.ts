import { and, eq, isNotNull, lt, or, sql } from "drizzle-orm";
import { db } from "../db";
import { webhookLogs, webhookQueue } from "@workspace/db";
import { logSecurityEvent } from "../securityTelemetry";
import { getInboundWebhookProvider } from "./registry";
import { processInboundEvent } from "./handleInboundWebhook";
import { decodeQueuePayload, queuePayloadToEvent } from "./webhookQueuePayload";

export const REPLAY_ATTEMPT_BUDGET = 10;

const ORPHAN_AFTER_MS = 10 * 60 * 1000;

function backoffMsFor(attempts: number): number {
  const minutes = Math.min(2 ** Math.max(1, attempts), 60);
  return minutes * 60 * 1000;
}

const BACKOFF_ELAPSED_SQL = sql`
  COALESCE(${webhookQueue.processedAt}, ${webhookQueue.createdAt})
    < now() - (LEAST(POWER(2, GREATEST(${webhookQueue.attempts}, 1)), 60) * interval '1 minute')
`;

const MAX_PER_SWEEP = 25;

const CLAIMED = "replaying";

const ALERTED_MARKER = "[alerted]";

let sweepInFlight = false;

export interface ReplaySweepResult {
  examined: number;
  replayed: number;
  exhausted: number;
  skipped: number;
}

export async function replayInboundWebhookQueue(): Promise<ReplaySweepResult> {
  const result: ReplaySweepResult = { examined: 0, replayed: 0, exhausted: 0, skipped: 0 };
  if (sweepInFlight) return result;
  sweepInFlight = true;

  try {
    const orphanCutoff = new Date(Date.now() - ORPHAN_AFTER_MS);

    const columns = {
      id: webhookQueue.id,
      provider: webhookQueue.provider,
      payload: webhookQueue.payload,
      status: webhookQueue.status,
      attempts: webhookQueue.attempts,
      lastError: webhookQueue.lastError,
    };

    const staleClaim = sql`COALESCE(${webhookQueue.processedAt}, ${webhookQueue.createdAt}) < ${orphanCutoff.toISOString()}`;

    const orphans = await db
      .select(columns)
      .from(webhookQueue)
      .where(
        and(
          lt(webhookQueue.attempts, REPLAY_ATTEMPT_BUDGET),
          or(eq(webhookQueue.status, "processing"), eq(webhookQueue.status, CLAIMED)),
          staleClaim,
        ),
      )
      .orderBy(webhookQueue.id)
      .limit(MAX_PER_SWEEP);

    const retries =
      orphans.length >= MAX_PER_SWEEP
        ? []
        : await db
            .select(columns)
            .from(webhookQueue)
            .where(
              and(
                lt(webhookQueue.attempts, REPLAY_ATTEMPT_BUDGET),
                eq(webhookQueue.status, "failed"),
                BACKOFF_ELAPSED_SQL,
              ),
            )
            .orderBy(webhookQueue.id)
            .limit(MAX_PER_SWEEP - orphans.length);

    for (const row of [...orphans, ...retries]) {
      result.examined += 1;

      const claimed = await db
        .update(webhookQueue)
        .set({ status: CLAIMED, processedAt: new Date() })
        .where(and(eq(webhookQueue.id, row.id), eq(webhookQueue.status, row.status)))
        .returning({ id: webhookQueue.id });
      if (!claimed.length) {
        result.skipped += 1;
        continue;
      }

      const outcome = await replayOne(row);
      if (outcome === "replayed") result.replayed += 1;
      else if (outcome === "exhausted") result.exhausted += 1;
      else result.skipped += 1;
    }

    return result;
  } finally {
    sweepInFlight = false;
  }
}

type ReplayOutcome = "replayed" | "exhausted" | "skipped";

async function replayOne(row: {
  id: number;
  provider: string;
  payload: string;
  status: string;
  attempts: number;
  lastError: string | null;
}): Promise<ReplayOutcome> {
  const tag = `[${row.provider} Replay]`;

  const decoded = decodeQueuePayload(row.payload);
  if (!decoded) {
    await terminal(row.id, "payload could not be decoded — cannot replay");
    await alertOnce(row, "the stored replay record could not be decoded");
    return "exhausted";
  }

  const provider = getInboundWebhookProvider(row.provider);
  if (!provider) {
    await terminal(row.id, `no registered provider named "${row.provider}"`);
    await alertOnce(row, `no webhook provider named "${row.provider}" is registered`);
    return "exhausted";
  }

  if (decoded.kind === "meter_token" && !decoded.sensitiveReadable) {
    const why = decoded.hasSensitive
      ? "meter_token payload is present but no longer decrypts — KYC_ENCRYPTION_KEY may have been rotated"
      : "meter_token row predates encrypted payload storage — token was never persisted";
    await terminal(row.id, why);
    await alertOnce(
      row,
      `a prepaid electricity token notification cannot be replayed: ${why}. ` +
        "The customer has paid and has no token. Recover it from 9PSB's records by meter number and time",
    );
    return "exhausted";
  }

  const evt = queuePayloadToEvent(decoded, row.payload);

  const [logRow] = await db
    .select({ id: webhookLogs.id })
    .from(webhookLogs)
    .where(and(eq(webhookLogs.provider, row.provider), eq(webhookLogs.eventRef, decoded.ref)))
    .limit(1);

  const markLog = async (status: "processed" | "failed" | "skipped", reason?: string) => {
    if (!logRow?.id) return;
    if (status === "failed") {
      await db
        .update(webhookLogs)
        .set({
          status: "failed",
          eventRef: `released:${Date.now()}:${decoded.ref}`,
          eventType: reason ? `${decoded.kind}:${reason}`.slice(0, 120) : decoded.kind,
        })
        .where(eq(webhookLogs.id, logRow.id))
        .catch(() => {});
      return;
    }
    await db.update(webhookLogs).set({ status }).where(eq(webhookLogs.id, logRow.id)).catch(() => {});
  };

  let settled: "done" | "failed" | null = null;
  const markQueue = async (status: "done" | "failed", error?: string) => {
    settled = status;
    try {
      await db
        .update(webhookQueue)
        .set({
          status,
          processedAt: new Date(),
          lastError: error ? String(error).slice(0, 500) : null,
          attempts: sql`${webhookQueue.attempts} + 1`,
        })
        .where(eq(webhookQueue.id, row.id));
    } catch (err: any) {
      console.error(
        `${tag} ⛔ could not settle queue #${row.id} as ${status}: ${err?.message ?? err}. ` +
          "The attempt counter did not advance, so this row's replay budget is not being " +
          "spent — it will be re-examined as a stale claim.",
      );
    }
  };

  console.log(
    `${tag} replaying queue #${row.id} kind=${decoded.kind} ref=${decoded.ref} ` +
      `attempt=${row.attempts + 1}/${REPLAY_ATTEMPT_BUDGET} — re-confirming with the provider before ` +
      "any financial decision.",
  );

  try {
    await processInboundEvent({ provider, evt, tag, markLog, markQueue });
  } catch (err: any) {
    console.error(`${tag} replay of queue #${row.id} threw: ${err?.stack ?? err?.message}`);
    if (settled === null) await markQueue("failed", err?.message ?? "replay threw");
  }

  if (settled === null) {
    await markQueue("failed", "replay finished without settling the queue row");
  }

  const [after] = await db
    .select({ attempts: webhookQueue.attempts, status: webhookQueue.status, lastError: webhookQueue.lastError })
    .from(webhookQueue)
    .where(eq(webhookQueue.id, row.id))
    .limit(1);

  if (after && after.status !== "done" && after.attempts >= REPLAY_ATTEMPT_BUDGET) {
    await alertOnce(
      { ...row, attempts: after.attempts, lastError: after.lastError },
      `automatic replay is exhausted after ${after.attempts} attempts (last error: ` +
        `${after.lastError ?? "none recorded"})`,
    );
    return "exhausted";
  }

  return settled === "done" ? "replayed" : "skipped";
}

async function terminal(id: number, reason: string): Promise<void> {
  await db
    .update(webhookQueue)
    .set({
      status: "failed",
      processedAt: new Date(),
      lastError: reason.slice(0, 460),
      attempts: REPLAY_ATTEMPT_BUDGET,
    })
    .where(eq(webhookQueue.id, id))
    .catch(() => {});
}

async function alertOnce(
  row: { id: number; provider: string; payload: string; attempts: number; lastError: string | null },
  why: string,
): Promise<void> {
  const [current] = await db
    .select({ lastError: webhookQueue.lastError })
    .from(webhookQueue)
    .where(eq(webhookQueue.id, row.id))
    .limit(1);
  const existing = current?.lastError ?? row.lastError ?? null;
  if (existing?.includes(ALERTED_MARKER)) return;

  const decoded = decodeQueuePayload(row.payload);
  const ref = decoded?.ref ?? "unknown";
  const kind = decoded?.kind ?? "unknown";
  const claimed = decoded?.claimedAmount ?? "unknown";

  console.error(
    `[WebhookReplay] ⛔ queue #${row.id} (${row.provider} ${kind} ref=${ref}) needs MANUAL REVIEW — ${why}.`,
  );

  await logSecurityEvent("webhook_replay_exhausted", {
    severity: "critical",
    endpoint: `/api/webhooks/${row.provider}`,
    details:
      `Inbound ${kind} ref=${ref} (${row.provider}, webhook_queue #${row.id}) could not be settled ` +
      `automatically: ${why}. The webhook claimed ₦${claimed} — that figure is UNVERIFIED and must ` +
      "not be credited on its own authority; re-query the provider for the settled amount. Nothing " +
      "has been credited. Resolve via GET /api/admin/diag/webhook-failures.",
  }).catch(() => {});

  await db
    .update(webhookQueue)
    .set({ lastError: `${(existing ?? why).slice(0, 460)} ${ALERTED_MARKER}` })
    .where(eq(webhookQueue.id, row.id))
    .catch(() => {});
}

export async function countUnrecoveredWebhooks(): Promise<number> {
  const rows = await db
    .select({ id: webhookQueue.id })
    .from(webhookQueue)
    .where(and(eq(webhookQueue.status, "failed"), sql`${webhookQueue.attempts} >= ${REPLAY_ATTEMPT_BUDGET}`))
    .limit(200);
  return rows.length;
}

export async function countStalledWebhooks(): Promise<number> {
  const cutoff = new Date(Date.now() - ORPHAN_AFTER_MS * 3);
  const rows = await db
    .select({ id: webhookQueue.id })
    .from(webhookQueue)
    .where(
      and(
        or(eq(webhookQueue.status, "processing"), eq(webhookQueue.status, CLAIMED)),
        sql`COALESCE(${webhookQueue.processedAt}, ${webhookQueue.createdAt}) < ${cutoff.toISOString()}`,
      ),
    )
    .limit(200);
  return rows.length;
}

/**
 * The consumer that makes `webhook_queue` a recovery mechanism instead of a log.
 * ─────────────────────────────────────────────────────────────────────────────
 * WHAT THIS FIXES
 *
 * `handleInboundWebhook` answers the provider 200 and then does the money work. For
 * every failure it can SEE, recovery already worked: `markLog("failed")` releases the
 * `(provider, event_ref)` mutex, the provider retries, and `reclaimAbandonedMutex`
 * lets the retry through. That design was deliberate and it is left intact.
 *
 * It does not cover the process dying. A redeploy, an OOM kill or a severed database
 * connection between the ack and the end of `processInboundEvent` leaves:
 *
 *   • `webhook_logs`  — status `pending`, ref still locked
 *   • `webhook_queue` — status `processing`, never revisited
 *   • the provider    — holding a 200, so it will NEVER redeliver
 *
 * The old sweeper flipped those rows to `failed` and counted them. Counting is not
 * recovery: `routes.ts` said so in as many words ("nothing in this codebase consumes
 * webhook_queue. The table is write-only"). A real 9PSB settlement in that state had
 * left the sender's account and would never reach the customer without somebody
 * noticing a number on an admin page.
 *
 * ── HOW REPLAY STAYS SAFE ────────────────────────────────────────────────────
 *
 * 1. PROVIDER-AUTHORITATIVE, ALWAYS. Replay does not credit from the stored row. It
 *    calls `processInboundEvent`, which calls `provider.confirm()` itself, so every
 *    attempt re-establishes settlement and the amount from 9PSB. The stored
 *    `claimedAmount` is triage only. A row whose confirmation now fails is not
 *    credited — identically to a live delivery.
 *
 * 2. IDEMPOTENT BY CONSTRUCTION. We cannot know how far the dead attempt got, so
 *    replay assumes the worst and relies on the guards that were already there: the
 *    `creditNoteTag` lookup, the UNIQUE credit marker (`isDuplicateCreditMarker`),
 *    and `creditWallet`'s conditional update. Replaying a row that WAS credited is a
 *    no-op that settles as `processed`.
 *
 * 3. BOUNDED. Ten attempts, matching 9PSB's own documented retry budget (WaaS v3.1
 *    §9), with exponential backoff. On exhaustion the row is left terminal and a
 *    critical alert is raised exactly once — because the honest end state for money
 *    we cannot settle automatically is a human looking at it, not an infinite loop.
 *
 * 4. NEVER PLAINTEXT. The sensitive section of the payload — sender identity, and the
 *    prepaid meter token, which is a bearer instrument — is AES-256-GCM encrypted at
 *    rest and decrypted only inside `queuePayloadToEvent`, at the moment the provider
 *    operation needs it. Nothing here logs it, and no diagnostic returns it.
 */
import { and, eq, isNotNull, lt, or, sql } from "drizzle-orm";
import { db } from "../db";
import { webhookLogs, webhookQueue } from "@workspace/db";
import { logSecurityEvent } from "../securityTelemetry";
import { getInboundWebhookProvider } from "./registry";
import { processInboundEvent } from "./handleInboundWebhook";
import { decodeQueuePayload, queuePayloadToEvent } from "./webhookQueuePayload";

/**
 * Ten, deliberately the same number 9PSB use for their own retries (WaaS v3.1 §9).
 *
 * Matching them is not cosmetic. Our replay and their redelivery are two independent
 * routes to the same outcome, and a budget shorter than theirs would have us
 * declaring an event unrecoverable while the provider was still actively trying to
 * hand it to us — which is exactly the false alarm that teaches an operator to ignore
 * the alert that matters.
 */
export const REPLAY_ATTEMPT_BUDGET = 10;

/**
 * How long a `processing` row must sit before it is presumed orphaned.
 *
 * Comfortably longer than a real inline attempt (a server-to-server confirmation plus
 * a credit — seconds), so a live delivery is never yanked out from under itself. It
 * intentionally matches `ABANDONED_MUTEX_GRACE_MS`'s order of magnitude in
 * handleInboundWebhook: both are answering the same question, "is the attempt that
 * claimed this still alive?".
 */
const ORPHAN_AFTER_MS = 10 * 60 * 1000;

/** Exponential backoff, capped. attempts=1 → 2min, 2 → 4min, … 5+ → 60min. */
function backoffMsFor(attempts: number): number {
  const minutes = Math.min(2 ** Math.max(1, attempts), 60);
  return minutes * 60 * 1000;
}

/** Bound on one sweep, so a large backlog cannot make a tick run forever. */
const MAX_PER_SWEEP = 25;

/**
 * Marker appended to `last_error` so the exhaustion alert fires once, not every tick.
 *
 * Deliberately separate from the reason a row was parked. `terminal()` writes the reason
 * and nothing else, so `alertOnce` can still recognise a freshly-parked row as
 * un-alerted; if the two shared a marker, parking a row would silently suppress the
 * alert that parking it is supposed to raise.
 */
const ALERTED_MARKER = "[alerted]";

let sweepInFlight = false;

export interface ReplaySweepResult {
  examined: number;
  replayed: number;
  exhausted: number;
  skipped: number;
}

/**
 * One sweep. Safe to call on an interval; overlapping calls return immediately.
 */
export async function replayInboundWebhookQueue(): Promise<ReplaySweepResult> {
  const result: ReplaySweepResult = { examined: 0, replayed: 0, exhausted: 0, skipped: 0 };
  if (sweepInFlight) return result;
  sweepInFlight = true;

  try {
    const now = Date.now();
    const orphanCutoff = new Date(now - ORPHAN_AFTER_MS);

    /*
     * Candidates are the two states a dropped event can be in:
     *
     *   processing + stale  — the inline attempt died after the ack (the crash window)
     *   failed + under budget + past backoff — a handled failure worth another go
     *
     * `COALESCE(processed_at, created_at)` is the "last touched" clock. `processed_at`
     * is set on every attempt, not only on success, precisely so it can serve as that
     * clock without adding a column — which would mean a schema migration inside a
     * money-critical change, and every test that hand-rolls this table's DDL would
     * have to be updated in the same commit.
     */
    const candidates = await db
      .select({
        id: webhookQueue.id,
        provider: webhookQueue.provider,
        payload: webhookQueue.payload,
        status: webhookQueue.status,
        attempts: webhookQueue.attempts,
        lastError: webhookQueue.lastError,
      })
      .from(webhookQueue)
      .where(
        and(
          lt(webhookQueue.attempts, REPLAY_ATTEMPT_BUDGET),
          or(
            and(
              eq(webhookQueue.status, "processing"),
              sql`COALESCE(${webhookQueue.processedAt}, ${webhookQueue.createdAt}) < ${orphanCutoff.toISOString()}`,
            ),
            eq(webhookQueue.status, "failed"),
          ),
        ),
      )
      .orderBy(webhookQueue.id)
      .limit(MAX_PER_SWEEP);

    for (const row of candidates) {
      result.examined += 1;

      // Backoff applies to previously-failed rows. An orphan has already waited out
      // ORPHAN_AFTER_MS, which is its own delay.
      if (row.status === "failed" && row.attempts > 0) {
        const [fresh] = await db
          .select({ last: sql<string | null>`COALESCE(${webhookQueue.processedAt}, ${webhookQueue.createdAt})` })
          .from(webhookQueue)
          .where(eq(webhookQueue.id, row.id))
          .limit(1);
        const lastMs = fresh?.last ? new Date(fresh.last).getTime() : 0;
        if (lastMs && now - lastMs < backoffMsFor(row.attempts)) {
          result.skipped += 1;
          continue;
        }
      }

      /*
       * Claim it. The conditional update is the only thing serialising this against a
       * second sweeper or a concurrently-restarted instance: exactly one caller can move
       * the row out of the status it was read in.
       */
      const claimed = await db
        .update(webhookQueue)
        .set({ status: "processing", processedAt: new Date() })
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

  /*
   * A v1 row is one written before the payload carried an encrypted section. Every
   * financial kind still replays from it — the reference is all `confirm()` needs —
   * but a `meter_token` cannot, because the token itself was never stored and
   * `billspayment/status` does not return one. Saying so plainly beats a replay that
   * silently records an empty token.
   */
  if (decoded.kind === "meter_token" && !decoded.hasSensitive) {
    await terminal(row.id, "meter_token row predates encrypted payload storage — token was never persisted");
    await alertOnce(
      row,
      "a prepaid electricity token notification was dropped before the token could be stored. " +
        "The customer has paid and has no token. Recover it from 9PSB's records by meter number and time",
    );
    return "exhausted";
  }

  const evt = queuePayloadToEvent(decoded, row.payload);

  /*
   * Mirror the live path's mutex handling. If the original `webhook_logs` row is still
   * sitting `pending` (the crash case) we settle it exactly as the inline attempt
   * would have. If the live path already released it — renamed to
   * `released:<ts>:<ref>` — there is nothing to find and these become no-ops, which is
   * correct: the ref is free, and the credit guards inside `processInboundEvent` are
   * what prevent a double credit, not this row.
   */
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
    await db
      .update(webhookQueue)
      .set({
        status,
        processedAt: new Date(),
        lastError: error ? String(error).slice(0, 500) : null,
        attempts: sql`${webhookQueue.attempts} + 1`,
      })
      .where(eq(webhookQueue.id, row.id))
      .catch(() => {});
  };

  console.log(
    `${tag} replaying queue #${row.id} kind=${decoded.kind} ref=${decoded.ref} ` +
      `attempt=${row.attempts + 1}/${REPLAY_ATTEMPT_BUDGET} — re-confirming with the provider before ` +
      "any financial decision.",
  );

  try {
    await processInboundEvent({ provider, evt, tag, markLog, markQueue });
  } catch (err: any) {
    /*
     * `processInboundEvent` has its own catch-all, so arriving here means something
     * failed outside it. Recorded as an attempt so the budget still advances — a
     * failure mode that cannot be counted is a failure mode that loops forever.
     */
    console.error(`${tag} replay of queue #${row.id} threw: ${err?.stack ?? err?.message}`);
    if (settled === null) await markQueue("failed", err?.message ?? "replay threw");
  }

  /*
   * `processInboundEvent` always settles the queue row via `markQueue`, but if a new
   * code path ever forgets to, leaving the row `processing` would make it a permanent
   * orphan that this sweeper picks up every ten minutes forever. Counting the attempt
   * closes that.
   */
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

/**
 * Park a row permanently, without pretending it succeeded.
 *
 * The reason is written verbatim and alone — no alert marker — because it is the thing an
 * operator reads to find out what happened, and `alertOnce` appends its own marker
 * afterwards without disturbing it.
 */
async function terminal(id: number, reason: string): Promise<void> {
  await db
    .update(webhookQueue)
    .set({
      status: "failed",
      processedAt: new Date(),
      lastError: reason.slice(0, 460),
      // Pushed to the budget so no future sweep picks it up again.
      attempts: REPLAY_ATTEMPT_BUDGET,
    })
    .where(eq(webhookQueue.id, id))
    .catch(() => {});
}

/**
 * Raise the manual-review alert exactly once per row.
 *
 * The guard is a marker in `last_error` rather than anything in memory, so it holds
 * across restarts — the condition being alerted on is by definition one that outlives
 * a process.
 *
 * Nothing here interpolates the payload. The reference and the event kind are enough
 * to find the row, and the sensitive section must not travel into an alert channel.
 */
async function alertOnce(
  row: { id: number; provider: string; payload: string; attempts: number; lastError: string | null },
  why: string,
): Promise<void> {
  /*
   * Read the CURRENT value rather than the one captured when the row was selected.
   * `terminal()` may have written a more specific reason in between, and that reason is
   * what an operator needs to keep — clobbering it with this function's generic `why`
   * was exactly the bug the "parks a pre-encryption meter_token row" test caught.
   */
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

/**
 * Rows that automatic replay has given up on. Reporting only — kept because the old
 * sweeper's one genuinely useful behaviour was surfacing this count, and losing it
 * while adding replay would trade one blind spot for another.
 */
export async function countUnrecoveredWebhooks(): Promise<number> {
  const rows = await db
    .select({ id: webhookQueue.id })
    .from(webhookQueue)
    .where(and(eq(webhookQueue.status, "failed"), sql`${webhookQueue.attempts} >= ${REPLAY_ATTEMPT_BUDGET}`))
    .limit(200);
  return rows.length;
}

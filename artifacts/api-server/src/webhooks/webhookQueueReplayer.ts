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

/**
 * Exponential backoff, capped. attempts=1 → 2min, 2 → 4min, … 5+ → 60min.
 *
 * Mirrored in SQL by `BACKOFF_ELAPSED_SQL` so the filter happens in the database rather
 * than after selection — see the candidate query for why that distinction is load-bearing.
 * The two must agree; this is the readable copy and the SQL is the enforced one.
 */
function backoffMsFor(attempts: number): number {
  const minutes = Math.min(2 ** Math.max(1, attempts), 60);
  return minutes * 60 * 1000;
}

/**
 * The same ladder as `backoffMsFor`, evaluated in Postgres.
 *
 * `LEAST(POWER(2, GREATEST(attempts,1)), 60)` minutes since the row was last touched.
 * Applied in the WHERE clause because applying it in JavaScript after `LIMIT` was a
 * starvation bug: a deferred row still consumed one of the slots, so a backlog of
 * low-id rows inside their backoff could block every newer row — including the crash
 * orphans this exists for — for hours.
 */
const BACKOFF_ELAPSED_SQL = sql`
  COALESCE(${webhookQueue.processedAt}, ${webhookQueue.createdAt})
    < now() - (LEAST(POWER(2, GREATEST(${webhookQueue.attempts}, 1)), 60) * interval '1 minute')
`;

/** Bound on one sweep, so a large backlog cannot make a tick run forever. */
const MAX_PER_SWEEP = 25;

/**
 * The status a row wears while this replayer owns it.
 *
 * ── WHY A THIRD STATUS AND NOT JUST `processing` ─────────────────────────────
 *
 * The claim used to be `SET status='processing' WHERE status = <the status we read>`, and
 * for an orphaned row that status IS `processing` — so the predicate and the assignment
 * were the same value. Two concurrent sweepers both matched, both updated, and both got a
 * row back from `RETURNING`. It read like a compare-and-swap and excluded nobody, in
 * exactly the case the replayer exists to serve.
 *
 * That is not hypothetical: the boot sweep added alongside this means every instance in a
 * rolling deploy sweeps the same orphans within milliseconds, and `sweepInFlight` is a
 * module-level boolean that only excludes overlap inside one process.
 *
 * `processing → replaying` is a real transition, so the loser's predicate genuinely fails.
 * A replay that dies mid-flight leaves the row in `replaying`, which the orphan query
 * picks up again once it is older than the window — so the new status cannot strand a row
 * either.
 */
const CLAIMED = "replaying";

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
    const orphanCutoff = new Date(Date.now() - ORPHAN_AFTER_MS);

    const columns = {
      id: webhookQueue.id,
      provider: webhookQueue.provider,
      payload: webhookQueue.payload,
      status: webhookQueue.status,
      attempts: webhookQueue.attempts,
      lastError: webhookQueue.lastError,
    };

    /*
     * ── ORPHANS FIRST, AND SEPARATELY ────────────────────────────────────────────
     *
     * Two queries rather than one `OR`, because the two populations are not equally
     * urgent and mixing them inverted the priority.
     *
     * An orphan is money the provider believes it has delivered: it holds our 200, so it
     * will NEVER redeliver, and this replayer is the only thing that can settle it. A
     * `failed` row still has 9PSB's own retry schedule behind it.
     *
     * The old single query ordered by id and applied backoff after `LIMIT`, so 25 low-id
     * `failed` rows sitting in backoff could consume the whole window and starve every
     * newer row for hours — and `backoffMsFor` caps at 60 minutes, so one row can hold a
     * slot across roughly six hours of budget. The rows that lost were the highest ids:
     * the most recent, which is exactly where an orphan from the deploy that just ended
     * sits. Worse, the condition that fills the queue with `failed` rows (9PSB
     * unreachable) is the same condition that produces orphans, so the sweep starved
     * precisely when it was needed.
     *
     * `replaying` is included in the orphan query so a replay that itself died is picked
     * up again once it is stale, rather than being stranded by its own claim.
     */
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

    /*
     * Retries, with the backoff enforced IN SQL. A row still inside its window is never
     * selected, so it cannot consume a slot it is not going to use.
     */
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

      /*
       * Claim it. `processing`/`failed`/`replaying` → `replaying` is a real transition, so
       * exactly one caller can win — see CLAIMED for why the previous version excluded
       * nobody on the orphan path.
       */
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

  /*
   * A v1 row is one written before the payload carried an encrypted section. Every
   * financial kind still replays from it — the reference is all `confirm()` needs —
   * but a `meter_token` cannot, because the token itself was never stored and
   * `billspayment/status` does not return one. Saying so plainly beats a replay that
   * silently records an empty token.
   */
  if (decoded.kind === "meter_token" && !decoded.sensitiveReadable) {
    /*
     * Either the row predates encrypted payload storage, or the blob is present and no
     * longer decrypts — a KYC_ENCRYPTION_KEY rotation. Distinguished in the reason, because
     * "never stored" and "stored and now unreadable" send an operator to different places.
     */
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

  /*
   * Settle the live path's mutex row if it is still there — but note what this does NOT
   * do, because an earlier version of this comment claimed it "mirrors the live path's
   * mutex handling" and that was an overstatement worth correcting.
   *
   * It READS the `(provider, event_ref)` row. It never inserts or claims it. The live
   * path's actual mutual exclusion is `INSERT … ON CONFLICT` against
   * `UNIQUE(provider, event_ref)`, and the replay path does not participate in it at all.
   * So a replay CAN run concurrently with a live redelivery of the same event, and
   * nothing here serialises them.
   *
   * That is survivable, and it is worth being precise about why: the real gate on a double
   * credit is `uniq_transactions_credit_marker`, the partial unique index on
   * `transactions.note` created by `migrate_wallet_integrity`. It is a database-level
   * constraint rather than a read, so the loser of any race takes
   * `isDuplicateCreditMarker` and settles as `processed`. For the inbound credit path that
   * index is now the ONLY line of defence, which is a dependency a reader should be told
   * about rather than left to infer.
   *
   * If the live path already released the ref — renamed to `released:<ts>:<ref>` — there
   * is nothing to find and these become no-ops. The ref is free, which is correct.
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
      /*
       * The attempts increment is what bounds this loop, so losing it silently is not a
       * bookkeeping problem — it is an unbounded replay.
       *
       * This used to be `.catch(() => {})`. A row whose increment kept failing would be
       * re-selected every sweep for ever, re-driving a provider call each time, and would
       * never reach the budget that triggers the manual-review alert. That directly
       * contradicted the comment claiming the counter "closes that loop".
       *
       * It still must not throw — the money work has already happened by this point and
       * unwinding it is not an option — but it is now loud, and the row stays in `replaying`
       * so the orphan query re-examines it rather than the retry query hammering it.
       */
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

/**
 * Rows sitting in a non-terminal state that no longer look alive.
 *
 * Reported because the sweep this replayer replaced used to flip stuck `processing` rows to
 * `failed`, which at least made them visible to `/api/admin/diag/webhook-failures`. Removing
 * that flip in favour of real replay closed the recovery gap and opened a VISIBILITY gap:
 * neither the diag endpoint nor `countUnrecoveredWebhooks` matches a `processing` or
 * `replaying` row, so an orphan the replayer cannot drain would have appeared nowhere.
 *
 * A non-zero count here means events are stuck BEFORE the budget is spent — a different
 * problem from exhaustion, and one an operator should be able to see without reading logs.
 */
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

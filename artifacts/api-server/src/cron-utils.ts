import { hostname } from "node:os";

import { pool } from "./db";
import { lastZonedOccurrence } from "./time/businessDay";

/**
 * Background job scheduling that survives deploys, restarts and multiple instances.
 *
 * Due-ness comes from `scheduled_job_runs.last_success_at`, not process uptime. Each job
 * attempts after a jittered boot delay and then on every tick, and runs only if due.
 * Claiming is one conditional UPDATE, so two instances cannot both run a job. A timeout
 * keeps the lease because the work may still be running. A database error skips the
 * attempt. A failure does not advance `last_success_at`, so the job retries next tick.
 */

/** Identifies the process holding a lease, so a stuck job can be traced. */
const INSTANCE_ID = `${hostname()}:${process.pid}:${Math.random().toString(36).slice(2, 8)}`;

/**
 * Jobs running in this process. The lease stops instances overlapping; this stops one
 * process overlapping itself when a pass outlasts its `setInterval` tick.
 */
const runningHere = new Set<string>();

/**
 * Set on shutdown. Once true, no job starts a new pass in this process, so the pool can be
 * closed without cutting a fresh batch in half. Passes already running are left to finish
 * (see `cronPassesRunningHere`).
 */
let stopping = false;

export function stopSchedulingJobs(): void {
  stopping = true;
}

export function cronPassesRunningHere(): number {
  return runningHere.size;
}

export interface JobOutcome {
  /** How many records the pass actually touched, for the log line and the stored row. */
  records?: number;
  /** Anything worth seeing in the log beside the count. */
  note?: string;
}

/**
 * Whatever a job returns. Jobs return their own summaries; `normalise` extracts a
 * record count if there is one.
 */
export type JobResult = unknown;

/**
 * Context for one pass. `dueAt` is the scheduled moment the pass covers, not now: a
 * 23:59 close recovered at 00:30 must report on the previous day. Jobs may ignore it.
 */
export interface JobContext {
  dueAt: Date;
}

export type JobFn = (ctx: JobContext) => Promise<JobResult>;

/**
 * A wall-clock time of day in a named timezone. `timezone` is required so the schedule
 * does not depend on the host's timezone.
 */
export interface DailyAnchor {
  hour: number;
  minute?: number;
  /** An IANA name, e.g. `Africa/Lagos`. Use `BUSINESS_TIMEZONE` for business-day work. */
  timezone: string;
}

/**
 * The most recent occurrence of `anchor` at or before `now`, as a UTC instant. The
 * timezone arithmetic lives in `time/businessDay.ts`.
 */
export function lastDailyOccurrence(anchor: DailyAnchor, now: Date): Date {
  return lastZonedOccurrence({ hour: anchor.hour, minute: anchor.minute }, now, anchor.timezone);
}

export interface JobOptions {
  name: string;
  /**
   * How often to run. For a `dailyAt` job, set 24h: it is the lease floor, so a timed-out
   * daily pass is not retried the same day.
   */
  intervalMs: number;
  /**
   * Run once a day at this wall-clock time instead of every `intervalMs`. The job is due
   * once the anchor has passed with no success since, so a missed run happens on recovery.
   */
  dailyAt?: DailyAnchor;
  /**
   * Hard cap on a single pass. The run is marked TIMEOUT, but the work cannot be stopped,
   * so the lease is kept.
   */
  timeoutMs?: number;
  /** Fixed delay before the first attempt. Keeps provider traffic off the critical path at boot. */
  bootDelayMs?: number;
  /**
   * Random extra delay, 0..jitterMs, before the first attempt, so instances do not all
   * call a provider at once after a deploy.
   */
  jitterMs?: number;
  /** Raise a security event once this job has failed repeatedly. Use for money and compliance work. */
  critical?: boolean;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const FAILURES_BEFORE_ALERT = 3;
/** How often a `dailyAt` job checks whether its anchor has gone by. See `scheduleJob`. */
const DAILY_TICK_MS = 60_000;

function normalise(result: JobResult): JobOutcome {
  if (typeof result === "number") return { records: result };
  if (result && typeof result === "object") {
    const r = result as Record<string, unknown>;
    const out: JobOutcome = {};
    if (typeof r.records === "number") out.records = r.records;
    if (typeof r.note === "string") out.note = r.note;
    // Without `records`, use the first numeric field and name it in the note.
    if (out.records === undefined) {
      const firstCount = Object.entries(r).find(([, v]) => typeof v === "number");
      if (firstCount) {
        out.records = firstCount[1] as number;
        out.note = out.note ?? `${firstCount[0]}=${firstCount[1]}`;
      }
    }
    return out;
  }
  return {};
}

/**
 * Stop waiting after `timeoutMs`. Returns a tagged result so a timeout is distinct from
 * a pass that returned nothing.
 */
export async function executeWithTimeout<T>(
  fn: () => Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<{ state: "done"; value: T } | { state: "failed"; error: Error } | { state: "timeout" }> {
  return new Promise((resolve) => {
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      console.warn(
        `[Cron] ${label} exceeded ${timeoutMs}ms — no longer waiting. The work may still be running, ` +
          `so its lease is held until it expires.`,
      );
      resolve({ state: "timeout" });
    }, timeoutMs);

    fn()
      .then((value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ state: "done", value });
      })
      .catch((error: any) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ state: "failed", error: error instanceof Error ? error : new Error(String(error)) });
      });
  });
}

export async function executeBatchWithTimeouts<T, R>(
  items: T[],
  fn: (item: T) => Promise<R>,
  timeoutMs: number,
  label: string,
): Promise<{ success: number; failed: number; errors: string[] }> {
  const errors: string[] = [];
  let success = 0;
  let failed = 0;

  for (let i = 0; i < items.length; i += 1) {
    const outcome = await executeWithTimeout(
      () => fn(items[i]!),
      timeoutMs,
      `${label} [item ${i + 1}/${items.length}]`,
    );
    if (outcome.state === "done") success += 1;
    else {
      failed += 1;
      errors.push(outcome.state === "timeout" ? "Timeout processing item" : outcome.error.message);
    }
  }

  return { success, failed, errors };
}

export type ClaimResult =
  | { claimed: true; lastSuccessAt: Date | null }
  | { claimed: false; reason: "NOT_DUE" | "HELD_ELSEWHERE" | "UNAVAILABLE" };

/**
 * Take the job if it is due and nobody else holds it. One UPDATE does both checks and
 * the write, so two instances cannot both claim.
 */
export async function claimJob(
  name: string,
  intervalMs: number,
  leaseMs: number,
  now: () => Date = () => new Date(),
  /**
   * For a daily job: only claim if the last success predates this moment. Computed in JS
   * so the anchor arithmetic can be tested without a database.
   */
  dueBefore?: Date | null,
): Promise<ClaimResult> {
  try {
    await pool.query(
      `INSERT INTO scheduled_job_runs (job_name, interval_ms) VALUES ($1, $2)
       ON CONFLICT (job_name) DO UPDATE SET interval_ms = EXCLUDED.interval_ms, updated_at = now()`,
      [name, String(intervalMs)],
    );

    /*
     * A daily job is due once its anchor has passed; others once `intervalMs` has passed
     * since the last success. Only pass parameters the SQL uses: Postgres rejects a
     * statement with an unused placeholder because it cannot infer its type.
     */
    const params: unknown[] = [name, String(leaseMs), INSTANCE_ID];
    let dueClause: string;
    if (dueBefore) {
      params.push(dueBefore.toISOString());
      dueClause = `(last_success_at IS NULL OR last_success_at < $${params.length}::timestamptz)`;
    } else {
      params.push(String(intervalMs));
      dueClause =
        `(last_success_at IS NULL
               OR last_success_at <= now() - ($${params.length}::bigint * interval '1 millisecond'))`;
    }

    const { rows } = await pool.query(
      `UPDATE scheduled_job_runs
          SET running_since = now(),
              lease_until   = now() + ($2::bigint * interval '1 millisecond'),
              locked_by     = $3,
              last_attempt_at = now(),
              total_runs    = total_runs + 1,
              updated_at    = now()
        WHERE job_name = $1
          -- not currently held, or the holder's lease has expired
          AND (running_since IS NULL OR lease_until IS NULL OR lease_until <= now())
          -- and genuinely due
          AND ${dueClause}
        RETURNING last_success_at`,
      params,
    );

    if (rows[0]) {
      return { claimed: true, lastSuccessAt: rows[0].last_success_at ? new Date(rows[0].last_success_at) : null };
    }

    // Read the refusal reason for logging only; the claim was decided above.
    const { rows: state } = await pool.query(
      `SELECT running_since, lease_until, last_success_at FROM scheduled_job_runs WHERE job_name = $1`,
      [name],
    );
    const row = state[0];
    const held =
      row?.running_since && row?.lease_until && new Date(row.lease_until).getTime() > now().getTime();
    return { claimed: false, reason: held ? "HELD_ELSEWHERE" : "NOT_DUE" };
  } catch (err: any) {
    console.error(
      `[Cron] ${name}: could not reach the schedule table (${err?.message}). ` +
        `Skipping this attempt rather than running without a claim.`,
    );
    return { claimed: false, reason: "UNAVAILABLE" };
  }
}

/** Release the lease and record the outcome. A timeout keeps the lease. */
export async function finishJob(
  name: string,
  input: {
    outcome: "SUCCESS" | "FAILED" | "TIMEOUT";
    durationMs: number;
    records?: number;
    error?: string;
  },
): Promise<number> {
  try {
    if (input.outcome === "SUCCESS") {
      await pool.query(
        `UPDATE scheduled_job_runs
            SET running_since = NULL, lease_until = NULL, locked_by = NULL,
                last_success_at = now(), last_outcome = 'SUCCESS', last_error = NULL,
                last_duration_ms = $2, last_records = $3,
                consecutive_failures = 0, updated_at = now()
          WHERE job_name = $1`,
        [name, input.durationMs, input.records ?? null],
      );
      return 0;
    }

    if (input.outcome === "TIMEOUT") {
      /*
       * Keep the lease: the pass may still be running, and another instance would repeat
       * its provider calls and writes.
       */
      const { rows } = await pool.query(
        `UPDATE scheduled_job_runs
            SET last_outcome = 'TIMEOUT', last_error = $3, last_duration_ms = $2,
                consecutive_failures = consecutive_failures + 1, updated_at = now()
          WHERE job_name = $1
          RETURNING consecutive_failures`,
        [name, input.durationMs, input.error ?? "Exceeded its timeout"],
      );
      return Number(rows[0]?.consecutive_failures ?? 0);
    }

    const { rows } = await pool.query(
      `UPDATE scheduled_job_runs
          SET running_since = NULL, lease_until = NULL, locked_by = NULL,
              last_outcome = 'FAILED', last_error = $3, last_duration_ms = $2,
              consecutive_failures = consecutive_failures + 1, updated_at = now()
        WHERE job_name = $1
        RETURNING consecutive_failures`,
      [name, input.durationMs, (input.error ?? "").slice(0, 2000)],
    );
    return Number(rows[0]?.consecutive_failures ?? 0);
  } catch (err: any) {
    console.error(`[Cron] ${name}: could not record the run outcome: ${err?.message}`);
    return 0;
  }
}

/** One attempt: guard, claim, run, record. Exported so a test can drive it without timers. */
export async function attemptJob(opts: JobOptions, fn: JobFn): Promise<ClaimResult["claimed"] | false> {
  const { name, intervalMs } = opts;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  // Covers a timed-out pass; `intervalMs` is the floor so a job is not reclaimed before its next tick.
  const leaseMs = Math.max(timeoutMs * 3, intervalMs);

  if (stopping) return false;

  if (runningHere.has(name)) {
    console.warn(`[Cron] ${name}: previous pass still running in this process — skipping this tick.`);
    return false;
  }

  // For a daily job `dueAt` is the anchor that made it due; for an interval job it is now.
  const at = new Date();
  const dueAt = opts.dailyAt ? lastDailyOccurrence(opts.dailyAt, at) : at;

  const claim = await claimJob(name, intervalMs, leaseMs, () => at, opts.dailyAt ? dueAt : null);
  if (!claim.claimed) {
    if (claim.reason === "HELD_ELSEWHERE") {
      console.log(`[Cron] ${name}: held by another instance — skipping.`);
    }
    return false;
  }

  runningHere.add(name);
  const started = Date.now();
  console.log(
    `[Cron] ${name}: started (last success ${claim.lastSuccessAt?.toISOString() ?? "never"}` +
      (opts.dailyAt ? `, covering ${dueAt.toISOString()}` : "") +
      `).`,
  );

  const outcome = await executeWithTimeout(() => fn({ dueAt }), timeoutMs, name);
  const durationMs = Date.now() - started;
  runningHere.delete(name);

  if (outcome.state === "done") {
    const { records, note } = normalise(outcome.value);
    await finishJob(name, { outcome: "SUCCESS", durationMs, records });
    console.log(
      `[Cron] ${name}: ok in ${durationMs}ms` +
        (records === undefined ? "" : `, ${records} record(s)`) +
        (note ? ` — ${note}` : ""),
    );
    return true;
  }

  const failures = await finishJob(name, {
    outcome: outcome.state === "timeout" ? "TIMEOUT" : "FAILED",
    durationMs,
    error: outcome.state === "timeout" ? `Exceeded ${timeoutMs}ms` : outcome.error.message,
  });
  console.error(
    `[Cron] ${name}: ${outcome.state} after ${durationMs}ms` +
      (outcome.state === "failed" ? ` — ${outcome.error.message}` : "") +
      ` (consecutive failures: ${failures})`,
  );

  if (opts.critical && failures >= FAILURES_BEFORE_ALERT) {
    try {
      const { logSecurityEvent } = await import("./securityTelemetry");
      await logSecurityEvent("scheduled_job_failing", {
        endpoint: `cron/${name}`,
        severity: "high",
        details:
          `${name} has failed ${failures} times in a row. ` +
          `Whatever it reconciles is not being reconciled.`,
      });
    } catch {
      /* telemetry must not take a scheduler down */
    }
  }
  return false;
}

/**
 * Register a job. Attempts once shortly after boot and then on every tick; the stored
 * schedule decides whether an attempt does any work.
 */
export function scheduleJob(opts: JobOptions, fn: JobFn): void {
  const jitter = Math.floor(Math.random() * (opts.jitterMs ?? 0));
  const firstDelay = (opts.bootDelayMs ?? 0) + jitter;

  /*
   * Daily jobs are polled every minute so a missed anchor is picked up promptly and the
   * close does not drift past midnight. A tick that is not due is one cheap UPDATE.
   */
  const tickMs = opts.dailyAt ? DAILY_TICK_MS : opts.intervalMs;

  setTimeout(() => {
    void attemptJob(opts, fn);
    setInterval(() => void attemptJob(opts, fn), tickMs);
  }, firstDelay);

  const cadence = opts.dailyAt
    ? `daily at ${String(opts.dailyAt.hour).padStart(2, "0")}:${String(opts.dailyAt.minute ?? 0).padStart(2, "0")} ` +
      `${opts.dailyAt.timezone} (checked every ${Math.round(tickMs / 1000)}s)`
    : `every ${Math.round(opts.intervalMs / 1000)}s`;

  console.log(
    `[Cron] ${opts.name} registered: ${cadence}, ` +
      `first attempt in ${Math.round(firstDelay / 1000)}s` +
      (opts.critical ? " (critical)" : ""),
  );
}

export interface JobHealth {
  jobName: string;
  intervalMs: number;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastOutcome: string | null;
  lastError: string | null;
  lastDurationMs: number | null;
  lastRecords: number | null;
  consecutiveFailures: number;
  totalRuns: number;
  runningSince: string | null;
  lockedBy: string | null;
  /** How far past its interval this job is. Zero when it is on schedule. */
  overdueMs: number;
}

/** The recorded run history of every scheduled job. */
export async function jobHealth(now: () => number = () => Date.now()): Promise<JobHealth[]> {
  const { rows } = await pool.query(
    `SELECT * FROM scheduled_job_runs ORDER BY job_name`,
  );
  return (rows as any[]).map((r) => {
    const intervalMs = Number(r.interval_ms);
    const last = r.last_success_at ? new Date(r.last_success_at).getTime() : null;
    const due = last === null ? 0 : last + intervalMs;
    return {
      jobName: String(r.job_name),
      intervalMs,
      lastAttemptAt: r.last_attempt_at ? new Date(r.last_attempt_at).toISOString() : null,
      lastSuccessAt: r.last_success_at ? new Date(r.last_success_at).toISOString() : null,
      lastOutcome: r.last_outcome ?? null,
      lastError: r.last_error ?? null,
      lastDurationMs: r.last_duration_ms === null ? null : Number(r.last_duration_ms),
      lastRecords: r.last_records === null ? null : Number(r.last_records),
      consecutiveFailures: Number(r.consecutive_failures ?? 0),
      totalRuns: Number(r.total_runs ?? 0),
      runningSince: r.running_since ? new Date(r.running_since).toISOString() : null,
      lockedBy: r.locked_by ?? null,
      overdueMs: last === null ? Number.MAX_SAFE_INTEGER : Math.max(0, now() - due),
    };
  });
}

/** Exposed for tests that need to assert the in-process overlap guard. */
export function __runningHere(): ReadonlySet<string> {
  return runningHere;
}

import { hostname } from "node:os";

import { pool } from "./db";
import { lastZonedOccurrence } from "./time/businessDay";

/**
 * Background job scheduling that survives deploys, restarts and a second instance.
 *
 * ## What was wrong
 *
 * `scheduleCronJob` was `setInterval` plus an optional `setImmediate`. Four consequences, all of which
 * bit:
 *
 *   1. **An hourly job with `runOnBoot: false` only ran if the process stayed up for an hour.** Deploys
 *      reset the timer, so during active work those jobs could go days without executing. A customer's
 *      Tier 2 approval sat pending for two weeks because the poll meant to catch a missed webhook kept
 *      being reset. `high-value-sweep` — a compliance control — and the 4-hourly provider-float monitor
 *      had the same shape.
 *   2. **`runOnBoot: true` was the opposite problem**: the pass re-ran on EVERY restart, so a crash loop
 *      became a burst of provider calls.
 *   3. **No record of anything.** "Did the compliance sweep run today?" had no answer but a log search.
 *   4. **No mutual exclusion.** Two instances ran every job twice, in parallel.
 *
 * ## The shape now
 *
 * Scheduling is decided by `scheduled_job_runs.last_success_at`, not by how long this process has been
 * alive. Every job ATTEMPTS on boot (after a jittered delay) and then on a tick; the attempt runs the
 * work only if the job is genuinely due. So:
 *
 *   - a restart cannot starve a job — the boot attempt finds it overdue and runs it;
 *   - a restart cannot duplicate work either — a job that succeeded a minute ago is not due;
 *   - a crash loop cannot hammer a provider, for the same reason;
 *   - a second instance cannot double-run, because claiming is a single conditional UPDATE.
 *
 * ## Deliberate choices
 *
 * **A timeout does not release the lease.** `executeWithTimeout` stops WAITING; it cannot cancel work
 * already in flight. Releasing the lease then would invite a second run of a pass that is still going,
 * which for a provider poll means duplicate billable calls and, worse, duplicate state writes. The
 * lease is left to expire on its own instead.
 *
 * **A database failure means skip, never run.** Every one of these jobs needs the database anyway, and
 * running without a claim is how two instances collide.
 *
 * **Failure does not advance `last_success_at`.** So a failed job stays due and is retried on the next
 * tick rather than waiting out a full interval.
 */

/** Which process holds a lease. Recorded so a stuck job can be traced to an instance. */
const INSTANCE_ID = `${hostname()}:${process.pid}:${Math.random().toString(36).slice(2, 8)}`;

/**
 * Jobs running in THIS process.
 *
 * The database lease stops two instances overlapping; this stops one instance overlapping itself.
 * `setInterval` fires on schedule regardless of whether the previous pass finished, so a 60-second job
 * that takes 90 seconds used to have two copies of itself running — which for `card-kyc-sync` meant the
 * same queue rows picked up twice.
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
 * Anything a job cares to return.
 *
 * Deliberately `unknown` rather than a union. Most of these passes already return a rich summary of
 * their own — a funding reconciliation, a drift sweep — and forcing every call site into a wrapper that
 * threw the summary away, just to satisfy this signature, would be the scheduler dictating terms to the
 * work. `normalise` picks out a record count if one is offered and ignores the rest.
 */
export type JobResult = unknown;

/**
 * What the scheduler tells a job about the pass it is running.
 *
 * `dueAt` is the scheduled moment this pass covers, which is NOT the same as "now". A daily close that
 * should have run at 23:59 and actually runs at 00:30 after an outage still has to report on the day
 * that ended, not the thirty minutes that have started. A job that derives a reporting window from
 * `new Date()` produces a confidently wrong record in exactly the situation the durable scheduler
 * exists to recover from.
 *
 * Optional at the call site: a job that does not care can keep taking no arguments.
 */
export interface JobContext {
  dueAt: Date;
}

export type JobFn = (ctx: JobContext) => Promise<JobResult>;

/**
 * A wall-clock time of day in a named timezone.
 *
 * `timezone` is required and has no default. It was previously implicit — the anchors came from
 * `Date.prototype.setHours`, which means "whatever timezone this process is in", so on a UTC host a
 * schedule written as 23:59 silently ran at 23:59 UTC and would have moved if the host changed. An
 * anchor that does not say which clock it refers to is not a specification.
 */
export interface DailyAnchor {
  hour: number;
  minute?: number;
  /** An IANA name, e.g. `Africa/Lagos`. Use `BUSINESS_TIMEZONE` for business-day work. */
  timezone: string;
}

/**
 * The most recent occurrence of `anchor` at or before `now`, as a UTC instant.
 *
 * Thin wrapper over `lastZonedOccurrence` so the scheduler's callers have one import. All the timezone
 * arithmetic, and its tests, live in `time/businessDay.ts`.
 */
export function lastDailyOccurrence(anchor: DailyAnchor, now: Date): Date {
  return lastZonedOccurrence({ hour: anchor.hour, minute: anchor.minute }, now, anchor.timezone);
}

export interface JobOptions {
  name: string;
  /**
   * How often to run, and — for a `dailyAt` job — the lease and overdue window, which should be 24h.
   *
   * It stays required with `dailyAt` because it still carries meaning: the lease floor. A daily pass
   * that TIMEOUT s therefore holds its claim for the rest of the day rather than being retried, which
   * is the safe direction when the pass charges a fee.
   */
  intervalMs: number;
  /**
   * Run once per day at this wall-clock time instead of every `intervalMs`.
   *
   * Due-ness becomes "today's occurrence has passed and we have not succeeded since it", so the pass
   * happens at the first tick at or after the anchor, and — the point of this — runs on recovery if the
   * process was down when the anchor went by, instead of waiting a further day.
   *
   * This replaced `setTimeout(untilNext2AM, () => { run(); setInterval(run, 24h) })`. That chain is
   * destroyed by every restart and silently re-armed for tomorrow, with no record of whether the run
   * ever happened. A job on that pattern which is redeployed near its anchor can go indefinitely
   * without running and nothing about it looks broken.
   */
  dailyAt?: DailyAnchor;
  /**
   * Hard cap on a single pass. The scheduler stops waiting after this and marks the run TIMEOUT; it
   * cannot stop the work, which is why the lease is held rather than released.
   */
  timeoutMs?: number;
  /** Fixed delay before the first attempt. Keeps provider traffic off the critical path at boot. */
  bootDelayMs?: number;
  /**
   * Random extra delay, 0..jitterMs, before the first attempt.
   *
   * With several instances this is what stops them all calling a provider in the same second after a
   * simultaneous deploy. It also spreads the boot attempts of unrelated jobs.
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
    /*
     * A summary that names no `records` still usually counts something. Taking the first numeric field
     * is better than recording nothing, and the note carries the shape so the number is never ambiguous.
     */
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
 * Stop waiting after `timeoutMs`.
 *
 * Returns a discriminated result rather than `null`, because "the pass returned nothing" and "the pass
 * is still running and we gave up on it" need different handling and the old `T | null` could not tell
 * them apart.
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
 * Take the job if it is due and nobody else holds it.
 *
 * One statement does both checks and the write, so two instances arriving together cannot both claim:
 * Postgres serialises the row update, and the second finds the predicates no longer true.
 */
export async function claimJob(
  name: string,
  intervalMs: number,
  leaseMs: number,
  now: () => Date = () => new Date(),
  /**
   * For a daily job: only claim if the last success predates this moment.
   *
   * Passed in as a parameter rather than computed in SQL so the anchor arithmetic stays a pure function
   * that can be tested without a database. It is still one atomic statement — this is a constant by the
   * time Postgres evaluates the predicate.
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
     * Two ways to be due. A daily job is due because its anchor went by; everything else because enough
     * time has passed since it last SUCCEEDED — in both cases never since it last attempted.
     *
     * The due parameter is appended last and the clause refers to it by position, so exactly the
     * parameters the statement uses are the ones supplied. Leaving an unused placeholder in the list is
     * not merely untidy: Postgres cannot infer a type for a parameter that appears nowhere and rejects
     * the whole statement, which `claimJob` would then report as an unreachable schedule table and skip.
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

    /*
     * Why it was refused, for the log only. Read after the fact, so it is a description rather than a
     * decision — the decision was made atomically above.
     */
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

/** Release the lease and record how it went. A timeout deliberately keeps the lease. */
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
       * The lease stays. The pass is still running as far as we know, and handing the job to another
       * instance now would double a provider poll and any write it makes.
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
  /*
   * Long enough that a pass which timed out is still covered. `intervalMs` is the floor so a job cannot
   * be reclaimed before its own next tick.
   */
  const leaseMs = Math.max(timeoutMs * 3, intervalMs);

  if (stopping) return false;

  if (runningHere.has(name)) {
    console.warn(`[Cron] ${name}: previous pass still running in this process — skipping this tick.`);
    return false;
  }

  /*
   * For a daily job, the moment this pass is accountable for: the anchor that made it due. A pass that
   * recovers a missed 23:59 close at 00:30 reports on the day that ended, not on the half hour that has
   * started. For an interval job there is no such moment, so `dueAt` is simply now.
   */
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
 * Register a job.
 *
 * Attempts once shortly after boot and then on every tick. Whether the attempt does any work is decided
 * by the persisted schedule, so registering is cheap and idempotent-ish: a job that just ran elsewhere
 * simply is not due.
 */
export function scheduleJob(opts: JobOptions, fn: JobFn): void {
  const jitter = Math.floor(Math.random() * (opts.jitterMs ?? 0));
  const firstDelay = (opts.bootDelayMs ?? 0) + jitter;

  /*
   * A daily job is polled, not slept through.
   *
   * Ticking every 24h would mean a process that boots at 02:05 does not look again until 26:05, so the
   * anchor it just missed stays missed. A minute is chosen rather than something coarser because the
   * daily close derives its reporting window from the anchor, and a run that drifts past midnight is a
   * report filed against the wrong day. The tick itself is one indexed UPDATE that matches no rows when
   * the job is not due, so polling is close to free.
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

/**
 * What every job has actually been doing — the answer to "has the compliance sweep run this week?",
 * which previously required searching logs and trusting that the process had stayed up.
 */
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

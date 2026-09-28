import { pool } from "./db";

export const TABLE = "scheduled_job_runs";

/**
 * When each background job last ran, and who is running it now.
 *
 * ## Why a table rather than a timer
 *
 * Every scheduled job was a bare `setInterval` inside the API process. That makes the schedule a
 * property of PROCESS UPTIME rather than of wall-clock time, and it fails in three ways:
 *
 *   1. **A restart resets the clock.** An hourly job with no boot run only ever fires if the process
 *      stays up for an uninterrupted hour. Deploy more often than that and it never runs at all. That
 *      is what left a customer's Tier 2 approval pending for a fortnight: 9PSB approved, the webhook
 *      was missed, and the poll that existed to catch exactly that kept being reset.
 *   2. **Nothing records that a job ran.** The only evidence was a log line, so "has the compliance
 *      sweep run this week?" was unanswerable.
 *   3. **Two instances both run everything.** There was no lock of any kind, so scaling out meant
 *      every provider poll happening twice.
 *
 * `last_success_at` makes the schedule durable: a job is due when its last success is older than its
 * interval, whatever the process has been doing. The lease columns make it exclusive.
 *
 * ## The lease
 *
 * `running_since` / `lease_until` / `locked_by` are a lock with an expiry rather than a flag. A flag
 * set by a process that then crashes is a job that never runs again; an expiring lease recovers by
 * itself. The claim is a single conditional UPDATE, so two instances racing cannot both win.
 */
export const CREATE_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS ${TABLE} (
    job_name             text PRIMARY KEY,
    interval_ms          bigint NOT NULL,
    last_attempt_at      timestamptz,
    last_success_at      timestamptz,
    last_outcome         text CHECK (last_outcome IN ('SUCCESS','FAILED','TIMEOUT')),
    last_error           text,
    last_duration_ms     integer,
    last_records         integer,
    consecutive_failures integer NOT NULL DEFAULT 0,
    total_runs           bigint NOT NULL DEFAULT 0,
    running_since        timestamptz,
    lease_until          timestamptz,
    locked_by            text,
    created_at           timestamptz NOT NULL DEFAULT now(),
    updated_at           timestamptz NOT NULL DEFAULT now()
  );
`;

export const INDEXES_SQL = [
  /* Read by the diagnostics endpoint, ordered by how overdue each job is. */
  `CREATE INDEX IF NOT EXISTS ${TABLE}_last_success_idx ON ${TABLE} (last_success_at NULLS FIRST);`,
];

export async function runScheduledJobsMigration(): Promise<void> {
  await pool.query(CREATE_TABLE_SQL);
  for (const sql of INDEXES_SQL) await pool.query(sql);
  console.log(`[Scheduler] ${TABLE} ready.`);
}

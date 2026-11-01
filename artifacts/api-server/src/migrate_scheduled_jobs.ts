import { pool } from "./db";

export const TABLE = "scheduled_job_runs";

/**
 * When each background job last ran, and who is running it now.
 *
 * A job is due when `last_success_at` is older than its interval, so the schedule survives
 * restarts and every run is recorded. `running_since` / `lease_until` / `locked_by` form an
 * expiring lease, so a crashed holder recovers on its own. The claim is a single conditional
 * UPDATE, so two instances cannot both win.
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

import { sql } from "drizzle-orm";

import { db } from "./db";

/**
 * One live reconciliation report per business day, enforced by a unique index on `reporting_day`.
 *
 * `period_start` cannot be the key: the close moved from UTC to Lagos midnight, so one business day
 * can have two `period_start` values. `reporting_day` is a timezone-free `date`.
 * Duplicates are marked `superseded_at` rather than deleted, because this is a compliance record.
 * The lowest id per day survives, which keeps the migration deterministic and safe to re-run.
 */
export const RECONCILIATION_UNIQUENESS_DDL: readonly string[] = [
  `ALTER TABLE reconciliation_reports ADD COLUMN IF NOT EXISTS reporting_day date`,
  `ALTER TABLE reconciliation_reports ADD COLUMN IF NOT EXISTS superseded_at timestamp`,

  /*
   * Backfill legacy rows with their UTC day. `period_start` holds UTC wall-clock time, and those rows
   * measured a UTC day, so they are not converted to Lagos. Newer rows get a Lagos day from the job.
   */
  `UPDATE reconciliation_reports
      SET reporting_day = (period_start)::date
    WHERE reporting_day IS NULL AND period_start IS NOT NULL`,

  // Retire every duplicate but the earliest for each day. Idempotent.
  `UPDATE reconciliation_reports r
      SET superseded_at = now()
    WHERE r.superseded_at IS NULL
      AND r.reporting_day IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM reconciliation_reports keep
         WHERE keep.reporting_day = r.reporting_day
           AND keep.superseded_at IS NULL
           AND keep.id < r.id
      )`,

  `CREATE UNIQUE INDEX IF NOT EXISTS reconciliation_reports_reporting_day_key
     ON reconciliation_reports (reporting_day)
     WHERE reporting_day IS NOT NULL AND superseded_at IS NULL`,

  // For the admin Reconciliation screen, which lists most recent first.
  `CREATE INDEX IF NOT EXISTS reconciliation_reports_day_desc_idx
     ON reconciliation_reports (reporting_day DESC NULLS LAST)`,
];

export async function runReconciliationUniquenessMigration(): Promise<void> {
  for (const statement of RECONCILIATION_UNIQUENESS_DDL) {
    await db.execute(sql.raw(statement));
  }
  console.log("[Migrate] reconciliation_reports: one live report per business day");
}

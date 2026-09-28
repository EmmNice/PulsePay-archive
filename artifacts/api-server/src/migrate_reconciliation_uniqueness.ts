import { sql } from "drizzle-orm";

import { db } from "./db";

/**
 * One reconciliation report per business day, enforced by the database.
 *
 * ## What went wrong without it
 *
 * `reconciliation_reports` had a primary key and nothing else — no uniqueness on the period. The close
 * ran at its 23:59 anchor on 2026-09-27 and filed a report. The job was then renamed as part of moving it
 * onto the durable scheduler, so it had no recorded history, decided it had never run, and correctly
 * caught up the most recent anchor — filing a second, identical report for the same day. Two rows, same
 * period, both claiming to be the close for the 27th.
 *
 * The catch-up was right. The table should have refused the duplicate.
 *
 * ## Why a new column rather than uniqueness on `period_start`
 *
 * `period_start` is a UTC instant and its meaning just changed: before the timezone cutover the close cut
 * days at UTC midnight, and afterwards at Lagos midnight, which is 23:00 the previous UTC date. The same
 * business day therefore has two different `period_start` values depending on when it was filed, so
 * uniqueness on that column would not have stopped one business day being reported twice across the
 * cutover. `reporting_day` is a `date` and carries no timezone, which makes it the only column here that
 * can answer "which day is this" unambiguously.
 *
 * ## Why duplicates are marked rather than deleted
 *
 * This is a compliance record. A duplicate is evidence of how it arose, and deleting it destroys the
 * audit trail for the one kind of row that should never quietly vanish. `superseded_at` retires a row
 * from the uniqueness rule while leaving it fully readable, and the choice is reversible with a single
 * UPDATE.
 *
 * The rule for picking the survivor is **lowest id wins**: the earliest row for a day is the one filed by
 * the pass that ran at that day's anchor, and a later row for a day already closed is by definition a
 * re-run. It is deterministic, so this migration is safe to re-run, and it does not depend on comparing
 * contents — which would not have helped here, the two rows being identical.
 */
export const RECONCILIATION_UNIQUENESS_DDL: readonly string[] = [
  `ALTER TABLE reconciliation_reports ADD COLUMN IF NOT EXISTS reporting_day date`,
  `ALTER TABLE reconciliation_reports ADD COLUMN IF NOT EXISTS superseded_at timestamp`,

  /*
   * Backfill the label each legacy row was actually filed under.
   *
   * `period_start` is `timestamp without time zone` holding a UTC wall-clock reading, so its date part IS
   * the UTC day those rows reported on. Deliberately NOT converted to Lagos: relabelling a row that
   * measured 00:00–23:59 UTC as a Lagos day would misstate what was measured. Rows from the cutover
   * onwards are written with a genuine Lagos business day by the job itself.
   */
  `UPDATE reconciliation_reports
      SET reporting_day = (period_start)::date
    WHERE reporting_day IS NULL AND period_start IS NOT NULL`,

  /*
   * Retire every duplicate but the earliest for each day. A no-op once it has run, and a no-op on a
   * table that never had duplicates.
   */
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

  // The admin Reconciliation screen lists most-recent-first and previously had no index to do it with.
  `CREATE INDEX IF NOT EXISTS reconciliation_reports_day_desc_idx
     ON reconciliation_reports (reporting_day DESC NULLS LAST)`,
];

export async function runReconciliationUniquenessMigration(): Promise<void> {
  for (const statement of RECONCILIATION_UNIQUENESS_DDL) {
    await db.execute(sql.raw(statement));
  }
  console.log("[Migrate] reconciliation_reports: one live report per business day");
}

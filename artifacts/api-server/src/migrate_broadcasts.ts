/**
 * Rich broadcast columns on `notifications`.
 *
 * WHY EVERY COLUMN IS NULLABLE
 * ─────────────────────────────────────────────────────────────────────────────
 * There are existing rows, and there is no backfill. That is a design decision rather than
 * laziness: both clients already derive a category from the free-string `type` column, so an
 * old row with `category = NULL` renders exactly as it does today. Making these NOT NULL with
 * defaults would have meant choosing a category for every historical notification, and the
 * derivation the clients already do is better than any single value we could pick.
 *
 * WHY NON-FATAL
 * ─────────────────────────────────────────────────────────────────────────────
 * Registered outside the group that refuses to boot. `notifyUser` writes these columns, so if
 * the migration failed every notification insert would throw — and `notifyUser` catches its own
 * failures by design, so the cost is a missing in-app row, not a failed payment. Refusing to
 * boot would turn a silent notification into a total outage, which is the same trade push and
 * email already make.
 *
 * Idempotent, so it is safe on a fresh database or one already migrated.
 */
export const BROADCAST_COLUMNS_SQL = [
  `ALTER TABLE notifications ADD COLUMN IF NOT EXISTS category varchar(16)`,
  `ALTER TABLE notifications ADD COLUMN IF NOT EXISTS icon_type varchar(24)`,
  `ALTER TABLE notifications ADD COLUMN IF NOT EXISTS short_summary text`,
  `ALTER TABLE notifications ADD COLUMN IF NOT EXISTS image_url text`,
  `ALTER TABLE notifications ADD COLUMN IF NOT EXISTS action_type varchar(16)`,
  `ALTER TABLE notifications ADD COLUMN IF NOT EXISTS action_target text`,
  `ALTER TABLE notifications ADD COLUMN IF NOT EXISTS action_label varchar(48)`,
  `ALTER TABLE notifications ADD COLUMN IF NOT EXISTS broadcast_id varchar(64)`,
];

export const BROADCAST_INDEXES_SQL = [
  /*
   * Partial: only broadcast rows have a broadcast_id, and transactional notifications are the
   * overwhelming majority of this table. A full index would carry a NULL entry for every
   * receipt, alert and reminder ever sent, to serve a query that only ever asks about
   * broadcasts.
   */
  `CREATE INDEX IF NOT EXISTS notifications_broadcast_idx
     ON notifications (broadcast_id) WHERE broadcast_id IS NOT NULL;`,
];

export async function runBroadcastMigration(): Promise<void> {
  const { pool } = await import("./db.js");
  for (const sql of BROADCAST_COLUMNS_SQL) await pool.query(sql);
  for (const sql of BROADCAST_INDEXES_SQL) await pool.query(sql);
  console.log("[Broadcast] notifications rich columns ready.");
}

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
  `CREATE INDEX IF NOT EXISTS notifications_broadcast_idx
     ON notifications (broadcast_id) WHERE broadcast_id IS NOT NULL;`,
];

export async function runBroadcastMigration(): Promise<void> {
  const { pool } = await import("./db.js");
  for (const sql of BROADCAST_COLUMNS_SQL) await pool.query(sql);
  for (const sql of BROADCAST_INDEXES_SQL) await pool.query(sql);
  console.log("[Broadcast] notifications rich columns ready.");
}

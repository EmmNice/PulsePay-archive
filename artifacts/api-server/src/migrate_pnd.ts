export const PND_COLUMNS_SQL = [
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS pnd_restricted_at timestamp`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS pnd_reason text`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS pnd_applied_by text`,
];

export const PND_INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS users_pnd_restricted_idx
    ON users (pnd_restricted_at) WHERE pnd_restricted_at IS NOT NULL;
`;

export const COMPLIANCE_SYNC_LOGS_TABLE = "compliance_sync_logs";

export const CREATE_COMPLIANCE_SYNC_LOGS_SQL = `
  CREATE TABLE IF NOT EXISTS ${COMPLIANCE_SYNC_LOGS_TABLE} (
    id              serial PRIMARY KEY,
    user_id         varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider        varchar(32) NOT NULL,
    operation       varchar(32) NOT NULL,
    detail          jsonb NOT NULL DEFAULT '{}'::jsonb,
    status          varchar(16) NOT NULL DEFAULT 'pending',
    attempts        integer NOT NULL DEFAULT 0,
    next_attempt_at timestamp NOT NULL DEFAULT now(),
    last_error      text,
    actor_id        text NOT NULL,
    synced_at       timestamp,
    created_at      timestamp NOT NULL DEFAULT now(),
    updated_at      timestamp NOT NULL DEFAULT now()
  );
`;

export const COMPLIANCE_SYNC_LOGS_INDEXES_SQL = [
  `CREATE INDEX IF NOT EXISTS compliance_sync_logs_due_idx ON ${COMPLIANCE_SYNC_LOGS_TABLE} (status, next_attempt_at);`,
  `CREATE INDEX IF NOT EXISTS compliance_sync_logs_user_idx ON ${COMPLIANCE_SYNC_LOGS_TABLE} (user_id, created_at);`,
];

export async function runPndMigration(): Promise<void> {
  const { pool } = await import("./db.js");
  for (const sql of PND_COLUMNS_SQL) await pool.query(sql);
  await pool.query(PND_INDEX_SQL);
  await pool.query(CREATE_COMPLIANCE_SYNC_LOGS_SQL);
  for (const sql of COMPLIANCE_SYNC_LOGS_INDEXES_SQL) await pool.query(sql);
  console.log(`[PND] users.pnd_* columns and ${COMPLIANCE_SYNC_LOGS_TABLE} ready.`);
}

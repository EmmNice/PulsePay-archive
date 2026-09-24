export const HIGH_VALUE_FLAGS_TABLE = "high_value_flags";

export const CREATE_HIGH_VALUE_FLAGS_SQL = `
  CREATE TABLE IF NOT EXISTS ${HIGH_VALUE_FLAGS_TABLE} (
    id                serial PRIMARY KEY,
    user_id           varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    trigger           varchar(32) NOT NULL,
    currency          varchar(8) NOT NULL,
    observed_amount   numeric(18,2) NOT NULL,
    threshold_amount  numeric(18,2) NOT NULL,
    kyc_tier          integer,
    at_tier_ceiling   boolean NOT NULL DEFAULT false,
    status            varchar(16) NOT NULL DEFAULT 'open',
    reviewed_by       text,
    reviewed_at       timestamp,
    review_note       text,
    created_at        timestamp NOT NULL DEFAULT now()
  );
`;

export const HIGH_VALUE_FLAGS_INDEXES_SQL = [
  `CREATE INDEX IF NOT EXISTS high_value_flags_status_idx ON ${HIGH_VALUE_FLAGS_TABLE} (status, created_at);`,
  `CREATE INDEX IF NOT EXISTS high_value_flags_user_idx ON ${HIGH_VALUE_FLAGS_TABLE} (user_id, created_at);`,
  `CREATE UNIQUE INDEX IF NOT EXISTS high_value_flags_open_unique
     ON ${HIGH_VALUE_FLAGS_TABLE} (user_id, trigger) WHERE status = 'open';`,
];

export async function runHighValueMigration(): Promise<void> {
  const { pool } = await import("./db.js");
  await pool.query(CREATE_HIGH_VALUE_FLAGS_SQL);
  for (const sql of HIGH_VALUE_FLAGS_INDEXES_SQL) await pool.query(sql);
  console.log(`[Risk] ${HIGH_VALUE_FLAGS_TABLE} ready.`);
}

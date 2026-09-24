export const DEVICES_TABLE = "push_devices";
export const OUTBOX_TABLE = "push_outbox";
export const RECEIPTS_TABLE = "push_receipts";
export const LEGACY_TABLE = "push_subscriptions";

export const CREATE_DEVICES_SQL = `
  CREATE TABLE IF NOT EXISTS ${DEVICES_TABLE} (
    id              serial PRIMARY KEY,
    user_id         varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token           text NOT NULL,
    platform        varchar(16) NOT NULL,
    device_id       text,
    disabled_at     timestamp,
    disabled_reason varchar(48),
    last_seen_at    timestamp NOT NULL DEFAULT now(),
    created_at      timestamp NOT NULL DEFAULT now()
  );
`;

export const CREATE_OUTBOX_SQL = `
  CREATE TABLE IF NOT EXISTS ${OUTBOX_TABLE} (
    id              serial PRIMARY KEY,
    dedupe_key      text NOT NULL,
    user_id         varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title           text NOT NULL,
    body            text NOT NULL,
    data            jsonb NOT NULL DEFAULT '{}'::jsonb,
    channel_id      varchar(32) NOT NULL DEFAULT 'general',
    status          varchar(16) NOT NULL DEFAULT 'pending',
    attempts        integer NOT NULL DEFAULT 0,
    next_attempt_at timestamp NOT NULL DEFAULT now(),
    last_error      text,
    created_at      timestamp NOT NULL DEFAULT now()
  );
`;

export const ALTER_OUTBOX_IMAGE_SQL = `ALTER TABLE ${OUTBOX_TABLE} ADD COLUMN IF NOT EXISTS image_url text;`;

export const CREATE_RECEIPTS_SQL = `
  CREATE TABLE IF NOT EXISTS ${RECEIPTS_TABLE} (
    ticket_id  text PRIMARY KEY,
    outbox_id  integer NOT NULL REFERENCES ${OUTBOX_TABLE}(id) ON DELETE CASCADE,
    token      text NOT NULL,
    created_at timestamp NOT NULL DEFAULT now()
  );
`;

export const INDEXES_SQL = [
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_${DEVICES_TABLE}_token ON ${DEVICES_TABLE} (token);`,
  `CREATE INDEX IF NOT EXISTS idx_${DEVICES_TABLE}_user_live ON ${DEVICES_TABLE} (user_id) WHERE disabled_at IS NULL;`,

  `CREATE UNIQUE INDEX IF NOT EXISTS idx_${OUTBOX_TABLE}_dedupe ON ${OUTBOX_TABLE} (dedupe_key);`,
  `CREATE INDEX IF NOT EXISTS idx_${OUTBOX_TABLE}_due ON ${OUTBOX_TABLE} (next_attempt_at) WHERE status = 'pending';`,

  `CREATE INDEX IF NOT EXISTS idx_${RECEIPTS_TABLE}_created ON ${RECEIPTS_TABLE} (created_at);`,
];

export const DROP_LEGACY_SQL = `DROP TABLE IF EXISTS ${LEGACY_TABLE};`;

export async function runPushDevicesMigration(): Promise<void> {
  const { pool } = await import("./db.js");
  await pool.query(CREATE_DEVICES_SQL);
  await pool.query(CREATE_OUTBOX_SQL);
  await pool.query(ALTER_OUTBOX_IMAGE_SQL);
  await pool.query(CREATE_RECEIPTS_SQL);
  for (const sql of INDEXES_SQL) await pool.query(sql);
  await pool.query(DROP_LEGACY_SQL);
  console.log(
    `[Push] ${DEVICES_TABLE}, ${OUTBOX_TABLE}, ${RECEIPTS_TABLE} ready; ${LEGACY_TABLE} dropped.`,
  );
}

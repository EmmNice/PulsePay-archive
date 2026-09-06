/**
 * Post No Debit columns, and the provider-restriction sync log.
 *
 * WHY NON-FATAL
 * ─────────────────────────────────────────────────────────────────────────────
 * Registered in app.ts outside the group that refuses to boot, alongside push and the
 * email outbox. The reasoning is the same shape but the conclusion deserves stating,
 * because this one guards money and the others do not:
 *
 * `evaluateSpend` reads `pndRestrictedAt` through a SELECT that names the column. If
 * the column does not exist, that SELECT throws — and both readers fail CLOSED
 * (`enforceKycLimits` answers 503 LIMIT_CHECK_UNAVAILABLE, and
 * `assertSpendWithinLimits` propagates and rolls the debit back). So a failed
 * migration here does not open a hole; it stops outbound money movement entirely,
 * which is loud, safe and immediately obvious.
 *
 * Refusing to boot would achieve the same outcome with a total outage instead of a
 * payments outage, and would also take down the inbound path — which is the half a
 * restricted account most needs to keep working.
 *
 * Idempotent, so it is safe on a fresh database or one already migrated.
 */
export const PND_COLUMNS_SQL = [
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS pnd_restricted_at timestamp`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS pnd_reason text`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS pnd_applied_by text`,
];

/**
 * Partial index: PND is rare, so the "who is restricted" query should not scan every
 * user. Matches the shape used for `virtual_cards.decline_review_required_at`.
 */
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

/**
 * Apply it.
 *
 * `./db.js` is imported lazily for the same reason as every other migration in this
 * package: it resolves the connection string on first import and throws when none is
 * configured, so a top-level import would mean the SQL constants above could not be
 * read — let alone asserted on — without a database.
 */
export async function runPndMigration(): Promise<void> {
  const { pool } = await import("./db.js");
  for (const sql of PND_COLUMNS_SQL) await pool.query(sql);
  await pool.query(PND_INDEX_SQL);
  await pool.query(CREATE_COMPLIANCE_SYNC_LOGS_SQL);
  for (const sql of COMPLIANCE_SYNC_LOGS_INDEXES_SQL) await pool.query(sql);
  console.log(`[PND] users.pnd_* columns and ${COMPLIANCE_SYNC_LOGS_TABLE} ready.`);
}

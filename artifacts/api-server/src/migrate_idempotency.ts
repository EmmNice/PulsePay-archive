import { pool } from "./db.js";

export async function runIdempotencyMigration(): Promise<{ created: boolean; indexVerified: boolean }> {
  const client = await pool.connect();
  try {
    const before = await client.query(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.tables WHERE table_name = 'idempotency_keys'
       ) AS present`,
    );
    const alreadyPresent = before.rows[0]?.present === true;

    await client.query(`
      CREATE TABLE IF NOT EXISTS idempotency_keys (
        id              serial PRIMARY KEY,
        user_id         text NOT NULL,
        scope           text NOT NULL,
        request_key     text NOT NULL,
        fingerprint     text NOT NULL,
        state           text NOT NULL DEFAULT 'in_progress',
        response_status integer,
        response_body   text,
        created_at      timestamp NOT NULL DEFAULT now(),
        settled_at      timestamp
      )
    `);

    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idempotency_keys_user_scope_key_idx
        ON idempotency_keys (user_id, scope, request_key)
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idempotency_keys_state_created_idx
        ON idempotency_keys (state, created_at)
    `);

    await client.query(`
      ALTER TABLE idempotency_keys ADD COLUMN IF NOT EXISTS money_ref text
    `);

    const idx = await client.query(
      `SELECT indexdef FROM pg_indexes
        WHERE tablename = 'idempotency_keys'
          AND indexname = 'idempotency_keys_user_scope_key_idx'`,
    );
    const def: string = idx.rows[0]?.indexdef ?? "";
    const indexVerified = /UNIQUE/i.test(def);
    if (!indexVerified) {
      throw new Error(
        "idempotency_keys_user_scope_key_idx is missing or not UNIQUE — refusing to " +
          "run, because payment idempotency would appear configured while providing " +
          "no protection.",
      );
    }

    return { created: !alreadyPresent, indexVerified };
  } finally {
    client.release();
  }
}

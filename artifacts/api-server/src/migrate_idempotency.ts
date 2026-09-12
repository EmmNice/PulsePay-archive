/**
 * Create the `idempotency_keys` table and its UNIQUE mutex.
 *
 * WHY THIS IS A MIGRATION SCRIPT AND NOT LEFT TO drizzle-kit
 * Deploys do not run `drizzle-kit push`, so a table that exists only in the
 * Drizzle model does not exist in the database. Adding the model alone would
 * make every money route throw on its first idempotency claim — and because
 * `idempotent()` deliberately fails closed with 503 rather than letting an
 * unprotected payment through, the entire payment surface would stop. The table
 * must therefore be ensured at boot, before routes are registered.
 *
 * The UNIQUE index is the load-bearing part. Without it the INSERT ... ON
 * CONFLICT DO NOTHING has nothing to conflict against, every claim succeeds, and
 * the whole mechanism silently degrades to no protection at all. That failure
 * would be invisible in testing, so the index is verified after creation rather
 * than assumed.
 *
 * Idempotent: safe on a fresh database, a partially-migrated one, or one that has
 * already been migrated.
 */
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

    // The mutex. Named to match the Drizzle model so `push` sees no drift.
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idempotency_keys_user_scope_key_idx
        ON idempotency_keys (user_id, scope, request_key)
    `);

    // Supports the retention sweep without scanning the table.
    await client.query(`
      CREATE INDEX IF NOT EXISTS idempotency_keys_state_created_idx
        ON idempotency_keys (state, created_at)
    `);

    /*
     * What money the key is bound to, once money has started moving.
     *
     * Added separately from the CREATE TABLE above so an already-migrated database gets
     * the column too — this file runs on every boot and most boots find the table
     * already there, in which case CREATE TABLE IF NOT EXISTS is a no-op and would
     * never add it.
     *
     * `idempotent()`'s socket-close fallback decides from the in-memory claim; this column is
     * what lets `reconcileBoundIdempotencyKeys` do the same job after a process death, and
     * then release the key once the bound transaction settles. Without it a crashed handler
     * leaves a row that is neither aged out nor counted, and the customer stays blocked with
     * nothing anywhere saying why.
     */
    await client.query(`
      ALTER TABLE idempotency_keys ADD COLUMN IF NOT EXISTS money_ref text
    `);

    // Verify rather than trust: a missing unique index degrades idempotency to
    // nothing, silently, and only under concurrency — the exact conditions least
    // likely to be reproduced before it costs someone a double debit.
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

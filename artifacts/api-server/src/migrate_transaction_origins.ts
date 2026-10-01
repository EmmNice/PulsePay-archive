import type { UniquenessQueryable } from "./migrate_account_uniqueness.js";
import { pool } from "./db.js";

/**
 * Who an inbound credit came from. See `transactionOrigins` in lib/db for what each column means
 * and when a sender counts as a PulsePay customer. Additive and idempotent: it creates a table and
 * indexes, and touches no existing row.
 */
export function transactionOriginsCommands(): string[] {
  return [
    `
    CREATE TABLE IF NOT EXISTS transaction_origins (
      id serial PRIMARY KEY,
      transaction_id integer NOT NULL UNIQUE,
      user_id varchar NOT NULL,
      direction text NOT NULL,
      peer_kind text NOT NULL,
      peer_user_id varchar,
      peer_name text,
      peer_bank text,
      peer_account_last4 text,
      match_method text NOT NULL,
      linked_bank_transfer_id integer,
      linked_transaction_id integer,
      provider_ref text,
      created_at timestamp NOT NULL DEFAULT now()
    );
    `,
    `CREATE INDEX IF NOT EXISTS transaction_origins_user_idx ON transaction_origins (user_id);`,
    `
    CREATE UNIQUE INDEX IF NOT EXISTS transaction_origins_linked_transfer_idx
      ON transaction_origins (linked_bank_transfer_id, direction)
      WHERE linked_bank_transfer_id IS NOT NULL;
    `,
  ];
}

export async function ensureTransactionOriginsTable(q: UniquenessQueryable = pool): Promise<void> {
  for (const sql of transactionOriginsCommands()) await q.query(sql);
}

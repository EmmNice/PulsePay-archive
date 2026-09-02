/**
 * Create the QR acceptance tables.
 *
 * WHY THIS IS A MIGRATION AND NOT JUST A MODEL
 * ─────────────────────────────────────────────────────────────────────────────
 * Deploys do not run `drizzle-kit push`. A table that exists only in
 * `lib/db/src/schema/schema.ts` does not exist in production, so the first
 * merchant registration would 500 on "relation does not exist" — after 9PSB had
 * already created the merchant on their side. That is the worst ordering
 * available: their records would hold a merchantNo that ours have no row for,
 * and because `qr/merchant` has no "get merchant" counterpart, recovering the
 * identifier would mean asking 9PSB by hand. The DDL has to be ensured at boot.
 *
 * WHAT THE UNIQUE INDEXES ARE DEFENDING
 * ─────────────────────────────────────────────────────────────────────────────
 * `qr_codes.sub_merchant_no` is the key an inbound QR payment is attributed by.
 * If two rows could share one, a scanned or settled code would resolve to two
 * different users and the only safe response would be to refuse — the same dead
 * end as an ambiguous account number on an inbound credit. The uniqueness is
 * what keeps attribution decidable, so it belongs in the database rather than in
 * whichever code path happens to insert.
 *
 * `qr_merchants.user_id` is unique for a related reason: a second registration
 * would split one user's codes across two 9PSB merchant identities with nothing
 * to say which is authoritative.
 */
import { pool } from "./db.js";

export function qrCommands(): string[] {
  return [
    `
    CREATE TABLE IF NOT EXISTS qr_merchants (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL,
      merchant_no text NOT NULL,
      name text NOT NULL,
      email text,
      address text,
      tin text NOT NULL,
      account_no text NOT NULL,
      account_name text,
      merchant_bears_fee boolean NOT NULL DEFAULT true,
      status text NOT NULL DEFAULT 'ACTIVE',
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    );
    `,

    `CREATE UNIQUE INDEX IF NOT EXISTS qr_merchants_merchant_no_idx ON qr_merchants (merchant_no);`,
    `CREATE UNIQUE INDEX IF NOT EXISTS qr_merchants_user_idx ON qr_merchants (user_id);`,
    `CREATE INDEX IF NOT EXISTS qr_merchants_tin_idx ON qr_merchants (tin);`,

    `
    CREATE TABLE IF NOT EXISTS qr_codes (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL,
      merchant_no text NOT NULL,
      sub_merchant_no text NOT NULL,
      reference text NOT NULL,
      provider_reference text,
      type text NOT NULL,
      code_url text NOT NULL,
      fixed_amount text,
      order_no text,
      order_sn text,
      label text,
      status text NOT NULL DEFAULT 'ACTIVE',
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    );
    `,

    /*
     * The attribution key. See the header note — this is the index that makes
     * "who owns this scanned code?" answerable with one row instead of two.
     */
    `CREATE UNIQUE INDEX IF NOT EXISTS qr_codes_sub_merchant_no_idx ON qr_codes (sub_merchant_no);`,
    `CREATE INDEX IF NOT EXISTS qr_codes_user_idx ON qr_codes (user_id);`,
    `CREATE INDEX IF NOT EXISTS qr_codes_merchant_no_idx ON qr_codes (merchant_no);`,
    `CREATE INDEX IF NOT EXISTS qr_codes_user_reference_idx ON qr_codes (user_id, reference);`,
    `CREATE INDEX IF NOT EXISTS qr_codes_order_sn_idx ON qr_codes (order_sn);`,
  ];
}

export async function runQrMigration(): Promise<void> {
  for (const sql of qrCommands()) {
    await pool.query(sql);
  }
}

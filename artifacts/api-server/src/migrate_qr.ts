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

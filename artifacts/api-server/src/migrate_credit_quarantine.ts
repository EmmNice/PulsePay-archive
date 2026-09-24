import type { UniquenessQueryable } from "./migrate_account_uniqueness.js";
import { pool } from "./db.js";

export function creditQuarantineCommands(): string[] {
  return [
    `
    CREATE TABLE IF NOT EXISTS inbound_credit_quarantine (
      id serial PRIMARY KEY,
      provider text NOT NULL,
      provider_ref text NOT NULL,
      event_kind text,
      amount numeric(14, 2) NOT NULL,
      account_number text,
      reason text NOT NULL,
      sender_name text,
      sender_account_number text,
      sender_bank text,
      status text NOT NULL DEFAULT 'open',
      attempts integer NOT NULL DEFAULT 1,
      last_seen_at timestamp NOT NULL DEFAULT now(),
      resolution_note text,
      resolved_by varchar,
      credited_user_id varchar,
      resolved_at timestamp,
      created_at timestamp NOT NULL DEFAULT now()
    );
    `,

    `
    CREATE UNIQUE INDEX IF NOT EXISTS inbound_credit_quarantine_provider_ref_idx
      ON inbound_credit_quarantine (provider, provider_ref);
    `,

    `
    CREATE INDEX IF NOT EXISTS inbound_credit_quarantine_open_idx
      ON inbound_credit_quarantine (created_at DESC)
      WHERE status = 'open';
    `,
  ];
}

export async function ensureCreditQuarantineTable(q: UniquenessQueryable = pool): Promise<void> {
  for (const sql of creditQuarantineCommands()) {
    await q.query(sql);
  }

  const { rows } = await q.query<{ open: string | number; total_amount: string | null }>(`
    SELECT COUNT(*) AS open, COALESCE(SUM(amount), 0)::text AS total_amount
      FROM inbound_credit_quarantine
     WHERE status = 'open';
  `);
  const open = Number(rows[0]?.open ?? 0);
  if (open > 0) {
    console.warn(
      `[Migration] ⚠ ${open} inbound credit(s) totalling ₦${rows[0]?.total_amount ?? "?"} are ` +
        "held in quarantine awaiting manual attribution. See GET /api/admin/credit-quarantine.",
    );
  }
}

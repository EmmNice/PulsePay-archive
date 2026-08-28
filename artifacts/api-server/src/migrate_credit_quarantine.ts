/**
 * Create the suspense account for inbound credits that cannot be attributed.
 *
 * WHY THIS IS A MIGRATION AND NOT JUST A MODEL
 * ─────────────────────────────────────────────────────────────────────────────
 * Deploys do not run `drizzle-kit push`. A table that exists only in
 * `lib/db/schema.ts` therefore does not exist in production, and the first unattributable
 * credit would hit "relation does not exist" inside the webhook's async block — where
 * the provider has already been acked, so the money would be lost exactly as before,
 * only now with a stack trace. The DDL has to be ensured at boot.
 *
 * WHAT THE TABLE IS FOR
 * ─────────────────────────────────────────────────────────────────────────────
 * Money that has genuinely arrived and belongs to SOMEBODY, where we cannot say who
 * with certainty. Attribution refuses to guess; before this table, refusing meant
 * marking the webhook row failed and returning — the deposit vanished from the
 * platform's point of view and no list existed of what was outstanding.
 *
 * Nothing in here is credited to any wallet. It is a queue of decisions for a human.
 */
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

    /*
     * One row per stuck credit, for ever — including after it has been resolved.
     *
     * Total rather than partial on `status` on purpose. A failed webhook releases its
     * mutex reference so that provider retries stay a working recovery path, which
     * means an unattributable credit is redelivered repeatedly. If this index were
     * scoped to open rows, a redelivery arriving after an operator had already credited
     * the money would open a SECOND quarantine row with no resolution note on it, and
     * the next operator would credit the same deposit again.
     *
     * With a total index the redelivery collides, and the write path turns that
     * collision into "increment attempts on the existing row" — where the resolution is
     * plainly visible.
     */
    `
    CREATE UNIQUE INDEX IF NOT EXISTS inbound_credit_quarantine_provider_ref_idx
      ON inbound_credit_quarantine (provider, provider_ref);
    `,

    // The operator's view is "what is still open, oldest first". Without this it is a
    // sequential scan, which is fine at three rows and not at three hundred thousand.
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

  // Surface the outstanding total in the boot log. An operator restarting the service
  // should not have to go and ask whether anybody's money is being held.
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

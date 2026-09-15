/**
 * The table for double-entry journal verification findings.
 * ─────────────────────────────────────────────────────────────────────────────
 * Idempotent (`CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`) and registered
 * NON-FATALLY in app.ts, following `runWalletDriftMigrations`.
 *
 * Non-fatal for the same reason the wallet drift table is: this holds findings ABOUT money, not
 * money. If the DDL fails, the sweep degrades to logging and the system behaves as it did before
 * the detector existed — a loss of visibility, not of function. Failing the boot over it would
 * turn a diagnostics gap into an outage.
 *
 * The SQL below must mirror `ledgerVerificationIncident` in `lib/db/src/schema/schema.ts`. That
 * duplication is the repository convention: a divergence between model and migration fails a
 * test rather than production. See `__tests__/ledgerIncidentDdlMirrorsModel.test.ts`.
 */
import { sql } from "drizzle-orm";

import { db } from "./db";

export const LEDGER_INCIDENT_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS ledger_verification_incident (
     id serial PRIMARY KEY,
     kind text NOT NULL,
     severity text NOT NULL,
     affected_count integer NOT NULL DEFAULT 0,
     amount_minor numeric(20,0),
     entry_count integer,
     detail text,
     related_refs text,
     status text NOT NULL DEFAULT 'OPEN',
     check_count integer NOT NULL DEFAULT 1,
     first_detected_at timestamp NOT NULL DEFAULT now(),
     last_checked_at timestamp NOT NULL DEFAULT now(),
     resolved_at timestamp,
     resolved_by varchar,
     resolution_note text
   )`,
  /*
   * One OPEN incident per kind, enforced by the database. The sweep runs on a timer, can overlap
   * itself, and runs on every app instance — there is no leader election anywhere in this
   * repository — so "check then insert" would produce one row per replica per pass.
   */
  `CREATE UNIQUE INDEX IF NOT EXISTS ledger_verification_incident_open_idx
     ON ledger_verification_incident (kind) WHERE status = 'OPEN'`,
  `CREATE INDEX IF NOT EXISTS ledger_verification_incident_status_idx
     ON ledger_verification_incident (status, severity)`,
];

export async function runLedgerIncidentMigrations(): Promise<void> {
  for (const statement of LEDGER_INCIDENT_DDL) {
    await db.execute(sql.raw(statement));
  }
  console.log("[Migrate] ledger verification incident table ready");
}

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

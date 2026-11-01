import { pool } from "./db";

export const TABLE = "name_change_provider_steps";

/**
 * One row per (change request, partner) recording whether that partner has done their part.
 *
 * See nameChangeProviderSteps.ts. A name change applies only after the bank confirms the account
 * name and the card side answers; confirmations are recorded, not re-queried at approval.
 * `provider` is BANK or CARD, not a vendor name, so audit rows survive a change of partner.
 */
export const CREATE_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS ${TABLE} (
    id            serial PRIMARY KEY,
    request_id    integer NOT NULL,
    provider      text NOT NULL CHECK (provider IN ('BANK','CARD')),
    state         text NOT NULL DEFAULT 'REQUIRED'
                  CHECK (state IN ('REQUIRED','SENT','CONFIRMED','REPLACEMENT_REQUIRED','NOT_APPLICABLE')),
    sent_at       timestamp,
    sent_by       varchar,
    confirmed_at  timestamp,
    confirmed_by  varchar,
    reference     text,
    evidence_key  text,
    note          text,
    created_at    timestamp NOT NULL DEFAULT now(),
    updated_at    timestamp NOT NULL DEFAULT now()
  );
`;

export const INDEXES_SQL = [
  // One row per partner per request, so staff cannot record contradictory answers for one partner.
  `CREATE UNIQUE INDEX IF NOT EXISTS ${TABLE}_request_provider_idx
     ON ${TABLE} (request_id, provider);`,
  `CREATE INDEX IF NOT EXISTS ${TABLE}_request_idx ON ${TABLE} (request_id);`,
];

export async function runNameChangeProviderStepsMigration(): Promise<void> {
  await pool.query(CREATE_TABLE_SQL);
  for (const sql of INDEXES_SQL) await pool.query(sql);
  console.log(`[NameChangeProviderSteps] ${TABLE} ready.`);
}

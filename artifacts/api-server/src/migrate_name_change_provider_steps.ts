import { pool } from "./db";

export const TABLE = "name_change_provider_steps";

/**
 * One row per (change request, partner) recording whether that partner has done their part.
 *
 * See nameChangeProviderSteps.ts for the model. The short version: a name change cannot be applied
 * inside PulsePay until the bank has confirmed the account name and the card side has an answer, and
 * those confirmations are RECORDED rather than re-derived from a live API call at the moment somebody
 * presses approve.
 *
 * `provider` holds BANK or CARD, deliberately not a vendor name. Which institution issues the NUBAN or
 * the plastic changes over time, and an audit row that names a vendor becomes wrong the day it changes.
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
  /*
   * One row per partner per request. A second row would let two members of staff record contradictory
   * answers for the same partner, and approval would then depend on which one it read first.
   */
  `CREATE UNIQUE INDEX IF NOT EXISTS ${TABLE}_request_provider_idx
     ON ${TABLE} (request_id, provider);`,
  `CREATE INDEX IF NOT EXISTS ${TABLE}_request_idx ON ${TABLE} (request_id);`,
];

export async function runNameChangeProviderStepsMigration(): Promise<void> {
  await pool.query(CREATE_TABLE_SQL);
  for (const sql of INDEXES_SQL) await pool.query(sql);
  console.log(`[NameChangeProviderSteps] ${TABLE} ready.`);
}

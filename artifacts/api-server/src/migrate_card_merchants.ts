/**
 * Merchant identity for card transactions.
 *
 * WHY THIS IS A MIGRATION AND NOT JUST A SCHEMA EDIT
 * ─────────────────────────────────────────────────────────────────────────────
 * Deploys do not run `drizzle-kit push`, so a table or column that exists only in
 * `schema.ts` does not exist in production. The symptom would not be a loud error
 * either: the webhook would throw on its INSERT, the retry would throw too, and
 * card spend would simply stop being recorded while every health check stayed
 * green. Same reasoning as `migrate_biller_brands.ts`.
 *
 * WHAT THIS ADDS
 * ─────────────────────────────────────────────────────────────────────────────
 *   1. Six merchant columns on `card_transactions` — the structured fields Swerv
 *      has been sending all along and which the write site was discarding.
 *   2. `card_merchants`, the discovered brand catalogue.
 *   3. An index on `card_transactions (card_id, created_at DESC)`.
 *
 * That third one is a pre-existing gap, not something this feature introduced.
 * `GET /api/cards/:cardId/transactions` filters on `card_id` and orders by
 * `created_at DESC`, and the table had no index but its primary key — so that
 * endpoint has been a sequential scan plus a sort since it was written. It is
 * fixed here because this change adds a second reader of the same access path and
 * doubling down on a full scan would be careless.
 *
 * NOTHING IS SEEDED
 * ─────────────────────────────────────────────────────────────────────────────
 * Unlike `biller_brands`, there is no seed list. The set of merchants a customer
 * might use a card at is open-ended and unknowable in advance; rows are discovered
 * from transactions as they arrive. A hand-written seed here would be a guess
 * about the future that produced wrong logos, which is the exact outcome the
 * resolver is designed to avoid.
 */
import { pool } from "./db.js";

export function cardMerchantCommands(): string[] {
  return [
    /*
     * ── The provider's merchant fields, on the transaction ────────────────────
     *
     * ADD COLUMN IF NOT EXISTS one at a time rather than a single statement,
     * because a partially-applied earlier run must be able to complete. All
     * nullable with no default: a row written before this existed genuinely has no
     * merchant data, and a default would fabricate the appearance of some.
     *
     * `merchant_name` is text, not varchar(n). Descriptors are supposed to be
     * ~22-40 characters and are not always; truncating the evidentiary record to
     * fit a limit we invented would lose the only detail a disputed charge turns
     * on.
     */
    `ALTER TABLE card_transactions ADD COLUMN IF NOT EXISTS merchant_name text;`,
    `ALTER TABLE card_transactions ADD COLUMN IF NOT EXISTS merchant_key text;`,
    `ALTER TABLE card_transactions ADD COLUMN IF NOT EXISTS merchant_mcc text;`,
    `ALTER TABLE card_transactions ADD COLUMN IF NOT EXISTS merchant_mid text;`,
    `ALTER TABLE card_transactions ADD COLUMN IF NOT EXISTS merchant_city text;`,
    `ALTER TABLE card_transactions ADD COLUMN IF NOT EXISTS merchant_country text;`,

    /*
     * ── The discovered brand catalogue ────────────────────────────────────────
     *
     * `merchant_key` is NOT NULL and uniquely indexed below: a row with no key
     * could never be joined to a transaction, so it would be unreachable data.
     *
     * `label` is NOT NULL because a row exists in order to be displayed. A
     * merchant we cannot name does not get a row — the transaction falls back to
     * its raw descriptor instead, which is honest.
     *
     * There is deliberately no foreign key from `card_transactions.merchant_key`
     * to here. A transaction is a fact that already happened and must be
     * insertable regardless; making the webhook's INSERT depend on a brand row
     * existing would mean a logo lookup could reject a real payment.
     */
    `
    CREATE TABLE IF NOT EXISTS card_merchants (
      id serial PRIMARY KEY,
      merchant_key text NOT NULL,
      label text NOT NULL,
      sample_descriptor text,
      mcc text,
      domain text,
      logo_url text,
      logo_url_dark text,
      logo_checked_at timestamp,
      logo_ok boolean,
      resolution_source text,
      resolution_score numeric(10, 2),
      resolved_at timestamp,
      review_needed boolean NOT NULL DEFAULT false,
      mark text,
      bg_color text,
      fg_color text,
      seen_count integer NOT NULL DEFAULT 1,
      last_seen_at timestamp DEFAULT now(),
      is_active boolean NOT NULL DEFAULT true,
      updated_by varchar,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    );
    `,
    /*
     * One row per merchant key. This is not cosmetic: the upsert on the write path
     * is `ON CONFLICT (merchant_key)`, which requires this index to exist or the
     * INSERT fails outright. Without uniqueness, "which logo for Netflix?" would
     * also have as many answers as there are duplicate rows.
     */
    `CREATE UNIQUE INDEX IF NOT EXISTS card_merchants_merchant_key_idx ON card_merchants (merchant_key);`,
    /* The resolver's work queue: never-resolved first, then stalest. */
    `CREATE INDEX IF NOT EXISTS card_merchants_resolved_idx ON card_merchants (resolved_at);`,
    /* The admin review queue: flagged rows, busiest merchant first. */
    `CREATE INDEX IF NOT EXISTS card_merchants_review_idx ON card_merchants (review_needed, seen_count);`,

    /*
     * ── The missing index on the transaction read path ────────────────────────
     *
     * `GET /api/cards/:cardId/transactions` does
     *   WHERE card_id = $1 ORDER BY created_at DESC LIMIT 100
     * and `card_transactions` carried no index but its primary key. Composite and
     * DESC-ordered so the query is an index scan that stops after 100 rows instead
     * of a full scan followed by a sort of every transaction the card ever made.
     */
    `CREATE INDEX IF NOT EXISTS card_transactions_card_created_idx ON card_transactions (card_id, created_at DESC);`,
    /*
     * Joining a page of transactions to their brands. Partial, because the vast
     * majority of historical rows have a NULL key and indexing those wastes space
     * on entries no query can use.
     */
    `CREATE INDEX IF NOT EXISTS card_transactions_merchant_key_idx ON card_transactions (merchant_key) WHERE merchant_key IS NOT NULL;`,
  ];
}

/**
 * Apply the migration.
 *
 * Statements run in order and independently. A failure is logged and rethrown —
 * unlike the logo refresh, this one MUST be loud: if the columns are absent the
 * webhook cannot record card spend, and silently continuing would lose money
 * movement rather than just a logo.
 */
export async function runCardMerchantMigration(): Promise<void> {
  const commands = cardMerchantCommands();
  for (const sql of commands) {
    try {
      await pool.query(sql);
    } catch (error) {
      console.error(
        `[migrate_card_merchants] FAILED: ${sql.trim().slice(0, 120)}...`,
        error instanceof Error ? error.message : error,
      );
      throw error;
    }
  }
  console.log(`[migrate_card_merchants] applied ${commands.length} statements`);
}

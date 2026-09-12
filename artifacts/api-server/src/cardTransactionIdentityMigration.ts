import { pool } from "./db.js";

const IDENTITY_INDEX = "card_transactions_funding_provider_txn_idx";
const UNSAFE_REFERENCE_INDEX = "card_transactions_funding_provider_ref_idx";
const LEGACY_WEBHOOK_GUARD = "card_transactions_block_legacy_funding_webhook";

/**
 * Phase 1 of the rolling migration.
 *
 * Install this before deploying typed writers. The trigger is the database deployment gate: old
 * synchronous-route writes remain allowed and participate in the compatibility index, while old
 * webhook writes whose provider_ref namespace cannot be known fail closed. The durable webhook
 * inbox releases failed claims for provider retry, so they are processed after a typed writer is
 * live rather than risking duplicate money application.
 */
export function cardTransactionIdentityPrepareCommands(): string[] {
  return [
    `ALTER TABLE card_transactions ADD COLUMN IF NOT EXISTS provider_name text;`,
    `ALTER TABLE card_transactions ADD COLUMN IF NOT EXISTS provider_transaction_id text;`,
    `ALTER TABLE card_transactions ADD COLUMN IF NOT EXISTS provider_reference text;`,
    `ALTER TABLE card_transactions ADD COLUMN IF NOT EXISTS provider_event_type text;`,
    `ALTER TABLE card_transactions ADD COLUMN IF NOT EXISTS funding_settled_at timestamp;`,
    `ALTER TABLE card_transactions ADD COLUMN IF NOT EXISTS funding_balance_applied_at timestamp;`,
    `ALTER TABLE card_transactions ADD COLUMN IF NOT EXISTS funding_balance_reversed_at timestamp;`,
    `
      CREATE OR REPLACE FUNCTION block_legacy_funding_webhook_write()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.provider_event_type IS NULL
           AND upper(coalesce(NEW.provider_category, '')) IN ('FUNDING', 'FUND')
           AND NEW.source_amount_ngn IS NULL THEN
          RAISE EXCEPTION USING
            ERRCODE = '57P03',
            MESSAGE = 'legacy untyped funding webhook is paused during typed-identity rollout';
        END IF;
        RETURN NEW;
      END;
      $$;
    `,
    `DROP TRIGGER IF EXISTS ${LEGACY_WEBHOOK_GUARD} ON card_transactions;`,
    `
      CREATE TRIGGER ${LEGACY_WEBHOOK_GUARD}
      BEFORE INSERT ON card_transactions
      FOR EACH ROW EXECUTE FUNCTION block_legacy_funding_webhook_write();
    `,
    /*
     * This is the one safe legacy backfill. The synchronous route has always written the issuer's
     * transaction.id to provider_ref and, unlike the webhook, writes source_amount_ngn/FX evidence.
     * Provider name comes from the card row. Ambiguous webhook-only rows remain untyped.
     */
    `
      UPDATE card_transactions AS ct
         SET provider_name = lower(vc.provider),
             provider_transaction_id = ct.provider_ref,
             provider_event_type = 'FUNDING',
             funding_settled_at = COALESCE(ct.funding_settled_at, ct.created_at, now()),
             funding_balance_applied_at = COALESCE(
               ct.funding_balance_applied_at,
               ct.created_at,
               now()
             )
        FROM virtual_cards AS vc
       WHERE vc.card_id = ct.card_id
         AND vc.provider IS NOT NULL
         AND ct.provider_name IS NULL
         AND ct.provider_transaction_id IS NULL
         AND ct.provider_event_type IS NULL
         AND ct.provider_ref IS NOT NULL
         AND (
           ct.source_amount_ngn IS NOT NULL
           OR ct.description LIKE 'Refund of tx #% to card:%'
         )
         AND ct.type = 'CREDIT';
    `,
  ];
}

/** Index DDL is intentionally separate: every statement runs outside a transaction block. */
export function cardTransactionIdentityConcurrentIndexCommands(): string[] {
  return [
    `DROP INDEX CONCURRENTLY IF EXISTS ${UNSAFE_REFERENCE_INDEX};`,
    `
      CREATE UNIQUE INDEX CONCURRENTLY ${IDENTITY_INDEX}
      ON card_transactions (
        card_id,
        (COALESCE(provider_transaction_id, provider_ref))
      )
      WHERE
        (provider_event_type = 'FUNDING' AND provider_transaction_id IS NOT NULL)
        OR (
          provider_event_type IS NULL
          AND provider_name IS NULL
          AND provider_transaction_id IS NULL
          AND provider_ref IS NOT NULL
          AND (
            source_amount_ngn IS NOT NULL
            OR description LIKE 'Refund of tx #% to card:%'
          )
          AND type = 'CREDIT'
        );
    `,
  ];
}

/**
 * Phase 2, run only after every old application instance has drained. Until then the trigger is
 * what queues old untyped webhook funding instead of guessing whether provider_ref is a reference.
 */
export function cardTransactionIdentityFinalizeCommands(): string[] {
  return [
    `DROP TRIGGER IF EXISTS ${LEGACY_WEBHOOK_GUARD} ON card_transactions;`,
    `DROP FUNCTION IF EXISTS block_legacy_funding_webhook_write();`,
  ];
}

async function runStatements(label: string, commands: readonly string[]): Promise<void> {
  for (const statement of commands) {
    try {
      /* Deliberately one pool query per statement; CONCURRENTLY cannot run in a transaction. */
      await pool.query(statement);
    } catch (error) {
      console.error(
        `[migrate_card_transaction_identity:${label}] FAILED: ${statement.trim().slice(0, 140)}...`,
        error instanceof Error ? error.message : error,
      );
      throw error;
    }
  }
}

export interface IdentityIndexState {
  is_unique: boolean;
  is_valid: boolean;
  is_ready: boolean;
  key_count: number;
  attribute_count: number;
  access_method: string;
  key_expressions: string[];
  definition: string;
  predicate: string | null;
}

const EXPECTED_IDENTITY_KEYS = [
  "card_id",
  "COALESCE(provider_transaction_id, provider_ref)",
] as const;
const EXPECTED_IDENTITY_PREDICATE =
  "provider_event_type = 'FUNDING'::text AND provider_transaction_id IS NOT NULL OR " +
  "provider_event_type IS NULL AND provider_name IS NULL AND provider_transaction_id IS NULL " +
  "AND provider_ref IS NOT NULL AND (source_amount_ngn IS NOT NULL OR " +
  "description ~~ 'Refund of tx #% to card:%'::text) AND type = 'CREDIT'::text";

/** Normalize catalog formatting only; do not remove boolean grouping or predicate terms. */
function normalizeCatalogSql(value: string): string {
  return value.replace(/"/g, "").replace(/\s+/g, " ").trim().toLowerCase();
}

export function isCompatibleCardTransactionIdentityIndex(index: IdentityIndexState): boolean {
  return (
    index.is_unique &&
    index.is_valid &&
    index.is_ready &&
    Number(index.key_count) === EXPECTED_IDENTITY_KEYS.length &&
    Number(index.attribute_count) === EXPECTED_IDENTITY_KEYS.length &&
    index.access_method === "btree" &&
    index.key_expressions.length === EXPECTED_IDENTITY_KEYS.length &&
    index.key_expressions.every(
      (expression, position) =>
        normalizeCatalogSql(expression) === normalizeCatalogSql(EXPECTED_IDENTITY_KEYS[position]!),
    ) &&
    index.predicate !== null &&
    normalizeCatalogSql(index.predicate) === normalizeCatalogSql(EXPECTED_IDENTITY_PREDICATE)
  );
}

async function readIdentityIndex(): Promise<IdentityIndexState | null> {
  const result = await pool.query<IdentityIndexState>(
    `SELECT i.indisunique AS is_unique,
            i.indisvalid AS is_valid,
            i.indisready AS is_ready,
            i.indnkeyatts AS key_count,
            i.indnatts AS attribute_count,
            am.amname AS access_method,
            ARRAY(
              SELECT pg_get_indexdef(i.indexrelid, position, true)
                FROM generate_series(1, i.indnkeyatts) AS position
               ORDER BY position
            ) AS key_expressions,
            pg_get_indexdef(i.indexrelid) AS definition,
            pg_get_expr(i.indpred, i.indrelid, true) AS predicate
       FROM pg_class c
       JOIN pg_index i ON i.indexrelid = c.oid
       JOIN pg_class t ON t.oid = i.indrelid
       JOIN pg_am am ON am.oid = c.relam
      WHERE t.relname = 'card_transactions'
        AND c.relname = $1`,
    [IDENTITY_INDEX],
  );
  return result.rows[0] ?? null;
}

/** Deployment command. Do not invoke this from application startup. */
export async function runCardTransactionIdentityDeploymentMigration(): Promise<void> {
  await runStatements("prepare", cardTransactionIdentityPrepareCommands());
  const [dropUnsafeReferenceIndex, createIdentityIndex] =
    cardTransactionIdentityConcurrentIndexCommands();
  await runStatements("remove-reference-index", [dropUnsafeReferenceIndex]);

  const existing = await readIdentityIndex();
  if (existing && isCompatibleCardTransactionIdentityIndex(existing)) {
    console.log(`[migrate_card_transaction_identity] preserving valid index ${IDENTITY_INDEX}`);
  } else {
    if (existing?.is_valid) {
      /* Never remove a live mutex and expose writers while rebuilding. */
      throw new Error(
        `${IDENTITY_INDEX} exists with an incompatible live definition; replace it with a ` +
          "concurrently-built index while retaining the old mutex",
      );
    }
    if (existing) {
      /* An interrupted concurrent build leaves an invalid remnant that IF NOT EXISTS cannot fix. */
      await runStatements("drop-invalid-index", [
        `DROP INDEX CONCURRENTLY IF EXISTS ${IDENTITY_INDEX};`,
      ]);
    }
    await runStatements("create-index", [createIdentityIndex]);
  }

  await verifyCardTransactionIdentityMigration();
  console.log("[migrate_card_transaction_identity] prepare/index phase complete");
}

export async function finalizeCardTransactionIdentityDeployment(): Promise<void> {
  await runStatements("finalize", cardTransactionIdentityFinalizeCommands());
  await verifyCardTransactionIdentityMigration();
  console.log("[migrate_card_transaction_identity] legacy webhook gate removed");
}

/**
 * Startup is read-only. It verifies columns plus the exact valid/ready unique index and rejects the
 * former provider-reference index; it never takes production write locks to repair schema.
 */
export async function verifyCardTransactionIdentityMigration(): Promise<void> {
  const requiredColumns = [
    "provider_name",
    "provider_transaction_id",
    "provider_reference",
    "provider_event_type",
    "funding_settled_at",
    "funding_balance_applied_at",
    "funding_balance_reversed_at",
  ];
  const columns = await pool.query<{ column_name: string }>(
    `SELECT column_name
       FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name = 'card_transactions'
        AND column_name = ANY($1::text[])`,
    [requiredColumns],
  );
  const presentColumns = new Set(columns.rows.map((row) => row.column_name));
  const missing = requiredColumns.filter((column) => !presentColumns.has(column));
  if (missing.length > 0) {
    throw new Error(`card transaction identity migration is missing columns: ${missing.join(", ")}`);
  }

  const indexes = await pool.query<IdentityIndexState & { index_name: string }>(
    `SELECT c.relname AS index_name,
            i.indisunique AS is_unique,
            i.indisvalid AS is_valid,
            i.indisready AS is_ready,
            i.indnkeyatts AS key_count,
            i.indnatts AS attribute_count,
            am.amname AS access_method,
            ARRAY(
              SELECT pg_get_indexdef(i.indexrelid, position, true)
                FROM generate_series(1, i.indnkeyatts) AS position
               ORDER BY position
            ) AS key_expressions,
            pg_get_indexdef(i.indexrelid) AS definition,
            pg_get_expr(i.indpred, i.indrelid, true) AS predicate
       FROM pg_class c
       JOIN pg_index i ON i.indexrelid = c.oid
       JOIN pg_class t ON t.oid = i.indrelid
       JOIN pg_am am ON am.oid = c.relam
      WHERE t.relname = 'card_transactions'
        AND c.relname = ANY($1::text[])`,
    [[IDENTITY_INDEX, UNSAFE_REFERENCE_INDEX]],
  );

  if (indexes.rows.some((row) => row.index_name === UNSAFE_REFERENCE_INDEX)) {
    throw new Error("unsafe provider-reference funding identity index still exists");
  }

  const identity = indexes.rows.find((row) => row.index_name === IDENTITY_INDEX);
  if (!identity || !isCompatibleCardTransactionIdentityIndex(identity)) {
    throw new Error(
      `${IDENTITY_INDEX} is missing, invalid, not ready, or does not match the compatibility definition`,
    );
  }
}

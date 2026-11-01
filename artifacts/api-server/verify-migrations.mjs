/**
 * Boots the production bundle against a real database and asserts the schema the
 * boot migrations created. verify-bundle.mjs uses an unreachable DATABASE_URL, so the
 * migration chain never runs there. Some migrations are fatal in app.ts, so a bad one
 * stops the container from starting. The checks query the catalogue rather than the
 * exit code, because `ADD COLUMN IF NOT EXISTS` succeeds even when it does nothing.
 *
 *     DATABASE_URL=postgres://user:pass@host:5432/db node verify-migrations.mjs
 *
 * This writes to the database. Use a scratch database, never production.
 */

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import pg from "pg";

const here = path.dirname(fileURLToPath(import.meta.url));
const entry = path.join(here, "dist", "index.mjs");

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL || /127\.0\.0\.1:1\b/.test(DATABASE_URL)) {
  console.error("✖ DATABASE_URL must point at a real, writable scratch database");
  process.exit(1);
}

const TIMEOUT_MS = 90_000;
const SUCCESS = "Server listening";

const CRITICAL_INDEXES = [
  ["card_kyc_sync_user_provider_tier_idx", "card_kyc_sync", ["user_id", "provider", "tier"], null],
  ["card_issuance_attempts_user_key_idx", "card_issuance_attempts", ["user_id", "idempotency_key"], null],
  ["card_issuance_attempts_open_user_currency_idx", "card_issuance_attempts", ["user_id", "currency"], "status NOT IN ('SUCCEEDED','REFUNDED','NEEDS_REVIEW')"],
  ["card_issuance_attempts_fee_tx_idx", "card_issuance_attempts", ["fee_transaction_id"], "fee_transaction_id IS NOT NULL"],
  ["card_issuance_attempts_refund_tx_idx", "card_issuance_attempts", ["refund_transaction_id"], "refund_transaction_id IS NOT NULL"],
  ["card_transactions_issuance_attempt_idx", "card_transactions", ["provider_reference"], "provider_event_type = 'ISSUANCE'"],
];
function canonicalPredicate(value) {
  return value == null ? null : value.toLowerCase().replace(/::(?:character varying|text)/g, "").replace(/[()\s"]/g, "");
}
function exactCriticalIndexes(rows) {
  if (!Array.isArray(rows) || rows.length !== CRITICAL_INDEXES.length) return false;
  return CRITICAL_INDEXES.every(([name, table, columns, predicate]) => {
    const actual = rows.find((row) => row.name === name);
    if (!actual || !actual.unique || actual.table !== table || JSON.stringify(actual.columns) !== JSON.stringify(columns)) return false;
    const got = canonicalPredicate(actual.predicate);
    const wanted = canonicalPredicate(predicate);
    return name === "card_issuance_attempts_open_user_currency_idx"
      ? got === wanted || got === "status<>allarray['succeeded','refunded','needs_review']"
      : got === wanted;
  });
}

/**
 * Objects the migrations must have produced, checked in the catalogue because an
 * idempotent migration succeeds whether or not it created anything.
 */
const EXPECTATIONS = [
  {
    what: "durable card KYC and issuance tables",
    sql: `SELECT count(*)::int AS n FROM information_schema.tables
           WHERE table_name IN ('card_kyc_sync','card_issuance_attempts')`,
    expect: (r) => r.n === 2,
    detail: (r) => `found ${r.n} of 2`,
  },
  {
    what: "card KYC claim, customer-create fence, call-fence, and bounded-review columns",
    sql: `SELECT count(*)::int AS n FROM information_schema.columns
           WHERE table_name='card_kyc_sync'
             AND column_name IN ('claim_token','lease_expires_at','provider_call_started_at',
                                 'provider_accepted_at','customer_create_started_at',
                                 'customer_create_accepted_at','review_after')`,
    expect: (r) => r.n === 7,
    detail: (r) => `found ${r.n} of 7`,
  },
  {
    what: "card issuance recovery, resolution-audit, and notification columns",
    sql: `SELECT count(*)::int AS n FROM information_schema.columns
           WHERE table_name='card_issuance_attempts'
             AND column_name IN ('provider_called_at','provider_accepted_at','activation_review_after',
                                 'completion_email_sent_at','refund_email_queued_at',
                                 'notification_attempts','notification_next_attempt_at',
                                 'resolution_action','resolution_admin_id','resolution_reason','resolution_at')`,
    expect: (r) => r.n === 11,
    detail: (r) => `found ${r.n} of 11`,
  },
  {
    what: "card issuance status constraint includes ambiguity and review states",
    sql: `SELECT pg_get_constraintdef(c.oid) AS definition FROM pg_constraint c
            JOIN pg_class t ON t.oid=c.conrelid
           WHERE t.relname='card_issuance_attempts' AND c.conname='card_issuance_attempts_status_check'`,
    expect: (r) => Boolean(r?.definition?.includes('OUTCOME_UNKNOWN') && r.definition.includes('AWAITING_ACTIVATION') && r.definition.includes('NEEDS_REVIEW')),
    detail: (r) => `definition = ${r?.definition ?? "missing"}`,
  },
  {
    what: "card KYC and issuance uniqueness indexes have exact tables, columns, and predicates",
    sql: `SELECT COALESCE(json_agg(json_build_object(
             'name', index_rel.relname,
             'table', table_rel.relname,
             'unique', idx.indisunique,
             'columns', ARRAY(
               SELECT attr.attname
                 FROM unnest(idx.indkey) WITH ORDINALITY AS keys(attnum, ord)
                 JOIN pg_attribute attr ON attr.attrelid=idx.indrelid AND attr.attnum=keys.attnum
                WHERE keys.ord <= idx.indnkeyatts ORDER BY keys.ord
             ),
             'predicate', pg_get_expr(idx.indpred, idx.indrelid)
           ) ORDER BY index_rel.relname), '[]'::json) AS indexes
      FROM pg_class index_rel
      JOIN pg_index idx ON idx.indexrelid=index_rel.oid
      JOIN pg_class table_rel ON table_rel.oid=idx.indrelid
     WHERE index_rel.relname IN ('card_kyc_sync_user_provider_tier_idx',
                                 'card_issuance_attempts_user_key_idx',
                                 'card_issuance_attempts_open_user_currency_idx',
                                 'card_issuance_attempts_fee_tx_idx',
                                 'card_issuance_attempts_refund_tx_idx',
                                 'card_transactions_issuance_attempt_idx')`,
    expect: (r) => exactCriticalIndexes(r.indexes),
    detail: (r) => `definitions = ${JSON.stringify(r.indexes ?? [])}`,
  },
  {
    what: "subscriptions dunning columns",
    sql: `SELECT count(*)::int AS n FROM information_schema.columns
           WHERE table_name = 'subscriptions'
             AND column_name IN ('status','retry_count','next_retry_at','last_attempt_at',
                                 'last_charged_at','last_failure_reason','current_cycle_key','updated_at')`,
    expect: (r) => r.n === 8,
    detail: (r) => `found ${r.n} of 8`,
  },
  {
    what: "subscription_billing_attempts table",
    sql: `SELECT count(*)::int AS n FROM information_schema.tables
           WHERE table_name = 'subscription_billing_attempts'`,
    expect: (r) => r.n === 1,
    detail: () => "table missing",
  },
  {
    /*
     * Prevents a duplicate charge for one billing cycle. Partial on outcome = 'CHARGED',
     * so failed attempts and dunning retries are unaffected.
     */
    what: "the CHARGED-per-cycle unique index",
    sql: `SELECT indexdef FROM pg_indexes
           WHERE indexname = 'subscription_billing_attempts_charged_cycle_idx'`,
    expect: (r) => Boolean(r?.indexdef?.includes("UNIQUE") && r.indexdef.includes("CHARGED")),
    detail: (r) => `indexdef = ${r?.indexdef ?? "missing"}`,
  },
  {
    what: "login_attempt_counters table",
    sql: `SELECT count(*)::int AS n FROM information_schema.tables
           WHERE table_name = 'login_attempt_counters'`,
    expect: (r) => r.n === 1,
    detail: () => "table missing",
  },
  {
    what: "facial_verification_attempts table",
    sql: `SELECT count(*)::int AS n FROM information_schema.tables
           WHERE table_name = 'facial_verification_attempts'`,
    expect: (r) => r.n === 1,
    detail: () => "table missing",
  },
  {
    what: "account security columns on users",
    sql: `SELECT count(*)::int AS n FROM information_schema.columns
           WHERE table_name = 'users'
             AND column_name IN ('known_device_hashes','last_device_hash','last_login_ip',
                                 'last_login_ip_prefix','last_login_at','transfer_hold_until',
                                 'transfer_hold_reason','face_template_encrypted',
                                 'face_template_object_key','face_template_source',
                                 'face_template_captured_at','requires_facial_verification',
                                 'facial_verified_at','facial_verification_attempts',
                                 'facial_verification_blocked_until')`,
    expect: (r) => r.n === 15,
    detail: (r) => `found ${r.n} of 15`,
  },
  {
    what: "idempotency_keys table (pre-existing fatal migration)",
    sql: `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name = 'idempotency_keys'`,
    expect: (r) => r.n === 1,
    detail: () => "table missing",
  },
  {
    /*
     * The five fields 9PSB require from the customer. 9PSB reject empty values without
     * saying which field is wrong.
     */
    what: "business_verifications customer-supplied corporate columns",
    sql: `SELECT count(*)::int AS n FROM information_schema.columns
           WHERE table_name = 'business_verifications'
             AND column_name IN ('business_email','business_phone','industrial_sector',
                                 'contact_person_first_name','contact_person_last_name')`,
    expect: (r) => r.n === 5,
    detail: (r) => `found ${r.n} of 5`,
  },
  {
    what: "qr_merchants and qr_codes tables",
    sql: `SELECT count(*)::int AS n FROM information_schema.tables
           WHERE table_name IN ('qr_merchants','qr_codes')`,
    expect: (r) => r.n === 2,
    detail: (r) => `found ${r.n} of 2`,
  },
  {
    /*
     * QR payments are attributed to their owner by `sub_merchant_no`, so it must be
     * unique in the database, not just in the insert paths.
     */
    what: "the qr_codes sub_merchant_no unique index",
    sql: `SELECT indexdef FROM pg_indexes WHERE indexname = 'qr_codes_sub_merchant_no_idx'`,
    expect: (r) => Boolean(r?.indexdef?.includes("UNIQUE")),
    detail: (r) => `indexdef = ${r?.indexdef ?? "missing"}`,
  },
  {
    // One 9PSB merchant identity per user, so a user's codes are never split across two.
    what: "the qr_merchants one-per-user unique index",
    sql: `SELECT indexdef FROM pg_indexes WHERE indexname = 'qr_merchants_user_idx'`,
    expect: (r) => Boolean(r?.indexdef?.includes("UNIQUE")),
    detail: (r) => `indexdef = ${r?.indexdef ?? "missing"}`,
  },
  {
    what: "fraud_alerts table (pre-existing fatal migration)",
    sql: `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name = 'fraud_alerts'`,
    expect: (r) => r.n === 1,
    detail: () => "table missing",
  },
  {
    /*
     * Vault withdrawals in flight. Without it every vault withdrawal fails and rolls back,
     * with only one `error` line in the boot log.
     */
    what: "vault_payouts table",
    sql: `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name = 'vault_payouts'`,
    expect: (r) => r.n === 1,
    detail: () => "table missing",
  },
  {
    /*
     * At most one pending payout per vault. Two would each hold the principal, and
     * cancelling one would duplicate the customer's savings. Checks both UNIQUE and the
     * `pending` predicate: a full unique index would block a second withdrawal for ever.
     */
    what: "the one-pending-payout-per-vault unique index",
    sql: `SELECT indexdef FROM pg_indexes
           WHERE indexname = 'vault_payouts_one_pending_per_vault_idx'`,
    expect: (r) => Boolean(r?.indexdef?.includes("UNIQUE") && /pending/.test(r.indexdef)),
    detail: (r) => `indexdef = ${r?.indexdef ?? "missing"}`,
  },
  {
    /*
     * One active row per account number. The migration only warns if duplicates block
     * the index, so its presence is asserted. Checks both UNIQUE and the `is_active`
     * predicate: a full unique index would block reissuing a retired number.
     */
    what: "the one-active-account-number unique index",
    sql: `SELECT indexdef FROM pg_indexes
           WHERE indexname = 'virtual_accounts_active_account_number_idx'`,
    expect: (r) =>
      Boolean(r?.indexdef?.includes("UNIQUE") && /is_active/.test(r.indexdef)),
    detail: (r) => `indexdef = ${r?.indexdef ?? "missing"}`,
  },
  {
    what: "the one-active-account-per-customer unique index",
    sql: `SELECT indexdef FROM pg_indexes
           WHERE indexname = 'virtual_accounts_active_user_idx'`,
    expect: (r) =>
      Boolean(r?.indexdef?.includes("UNIQUE") && /is_active/.test(r.indexdef)),
    detail: (r) => `indexdef = ${r?.indexdef ?? "missing"}`,
  },
  {
    /*
     * The suspense table. It is written after the webhook has been acked, so if it is
     * missing an unattributable credit is lost.
     */
    what: "inbound_credit_quarantine table",
    sql: `SELECT count(*)::int AS n FROM information_schema.tables
           WHERE table_name = 'inbound_credit_quarantine'`,
    expect: (r) => r.n === 1,
    detail: () => "table missing — unattributable inbound credits cannot be recorded",
  },
  {
    what: "one quarantine row per provider reference",
    sql: `SELECT indexdef FROM pg_indexes
           WHERE indexname = 'inbound_credit_quarantine_provider_ref_idx'`,
    expect: (r) => Boolean(r?.indexdef?.includes("UNIQUE")),
    detail: (r) => `indexdef = ${r?.indexdef ?? "missing"}`,
  },
  {
    /*
     * Fin's four planning tables. They are not in the Drizzle schema (see
     * src/fin/schema.ts), so only migrate_fin.ts creates them on the deploy path.
     */
    what: "fin planning tables (budgets, goals, memory, alerts)",
    sql: `SELECT count(*)::int AS n FROM information_schema.tables
           WHERE table_name IN ('fin_budgets','fin_goals','fin_memory','fin_alerts_sent')`,
    expect: (r) => r.n === 4,
    detail: (r) => `found ${r.n} of 4`,
  },
  {
    /*
     * Checks that the migration created them. `runFinWatch()` runs at boot and creates
     * the tables lazily, so existence alone proves nothing. Only migrate_fin.ts sets
     * FIN_MIGRATION_MARKER as the table comment; keep this prefix in sync with it.
     */
    what: "fin tables annotated by migrate_fin (not created lazily)",
    sql: `SELECT count(*)::int AS n
            FROM pg_class c
            JOIN pg_description d ON d.objoid = c.oid AND d.objsubid = 0
           WHERE c.relname IN ('fin_budgets','fin_goals','fin_memory','fin_alerts_sent')
             AND d.description LIKE 'Fin planning: ensured by migrate_fin.ts%'`,
    expect: (r) => r.n === 4,
    detail: (r) =>
      `${r.n} of 4 annotated — the tables exist but migrate_fin did not put them there`,
  },
  {
    /*
     * `budgets.ts` upserts with ON CONFLICT (user_id, category), which fails without
     * this unique index.
     */
    what: "one budget per category per customer",
    sql: `SELECT indexdef FROM pg_indexes WHERE indexname = 'fin_budgets_user_category'`,
    expect: (r) => Boolean(r?.indexdef?.includes("UNIQUE")),
    detail: (r) => `indexdef = ${r?.indexdef ?? "missing"}`,
  },
  {
    what: "one memory row per kind per customer",
    sql: `SELECT indexdef FROM pg_indexes WHERE indexname = 'fin_memory_user_kind'`,
    expect: (r) => Boolean(r?.indexdef?.includes("UNIQUE")),
    detail: (r) => `indexdef = ${r?.indexdef ?? "missing"}`,
  },
  {
    /*
     * Fin's alert dedupe. The INSERT is the claim, so without UNIQUE overlapping sweeps
     * notify the customer twice.
     */
    what: "one Fin alert per situation",
    sql: `SELECT indexdef FROM pg_indexes WHERE indexname = 'fin_alerts_sent_dedupe'`,
    expect: (r) => Boolean(r?.indexdef?.includes("UNIQUE")),
    detail: (r) => `indexdef = ${r?.indexdef ?? "missing"}`,
  },
  {
    /*
     * Without `identity_pending_since` the reconciler silently falls back to `updated_at`,
     * which unrelated updates keep refreshing, so the upgrade is never polled or alerted on.
     */
    what: "the Tier 2 pending clock (users.identity_pending_since)",
    sql: `SELECT count(*)::int AS n FROM information_schema.columns
           WHERE table_name = 'users' AND column_name = 'identity_pending_since'`,
    expect: (r) => r.n === 1,
    detail: (r) =>
      `found ${r.n} of 1 — the reconciler will fall back to updated_at, which can defer both polling and the stuck-upgrade alert`,
  },
  {
    /*
     * A name change is stored here and applied an hour later by `name-change-promote`.
     * Deploys do not run drizzle-kit push, so schema.ts alone does not create them.
     */
    what: "the delayed name change columns on users",
    sql: `SELECT count(*)::int AS n FROM information_schema.columns
           WHERE table_name = 'users'
             AND column_name IN ('pending_first_name','pending_middle_name',
                                 'pending_last_name','pending_name_effective_at')`,
    expect: (r) => r.n === 4,
    detail: (r) => `found ${r.n} of 4 — name changes cannot be scheduled or applied without all four`,
  },
  {
    /*
     * The sweep runs 720 times a day and reads only rows with a change scheduled.
     */
    what: "the partial index the name-change sweep reads",
    sql: `SELECT indexdef FROM pg_indexes WHERE indexname = 'users_pending_name_due_idx'`,
    expect: (r) => Boolean(r?.indexdef?.includes("pending_name_effective_at IS NOT NULL")),
    detail: (r) => `indexdef = ${r?.indexdef ?? "missing"}`,
  },
  {
    /*
     * Partial index for the scheduled poll of the few PENDING users.
     */
    what: "the pending-upgrade candidate index",
    sql: `SELECT indexdef FROM pg_indexes WHERE indexname = 'users_identity_pending_idx'`,
    expect: (r) => Boolean(r?.indexdef),
    detail: (r) => `indexdef = ${r?.indexdef ?? "missing"}`,
  },
  {
    /*
     * Every PENDING upgrade must have `identity_pending_since`. The reconciler treats a
     * missing value as very old, but a gap means the backfill missed rows.
     */
    what: "no open Tier 2 upgrade is missing its clock",
    sql: `SELECT count(*)::int AS n FROM users
           WHERE identity_status = 'PENDING' AND identity_pending_since IS NULL`,
    expect: (r) => r.n === 0,
    detail: (r) => `${r.n} PENDING upgrade(s) have no identity_pending_since`,
  },
  {
    /*
     * Support centre tables. They fail silently if missing: `findCuratedAnswers` never
     * throws and falls back to built-in knowledge, and a lost handoff just gets no reply.
     */
    what: "support AI and live-chat tables",
    sql: `SELECT count(*)::int AS n FROM information_schema.tables
           WHERE table_name IN ('support_kb_entries','support_handoffs','support_chat_turns',
                                'support_chat_sessions','support_chat_escalations',
                                'support_chat_messages','support_chat_customer_turns',
                                'support_notification_intents','support_socket_nonces','support_agent_presence')`,
    expect: (r) => r.n === 10,
    detail: (r) => `found ${r.n} of 10`,
  },
  {
    /*
     * Checks migrate_support_ai created them, as with the Fin marker. Keep this prefix in
     * sync with SUPPORT_AI_MIGRATION_MARKER in src/migrate_support_ai.ts.
     */
    what: "support tables annotated by migrate_support_ai",
    sql: `SELECT count(*)::int AS n
            FROM pg_class c
            JOIN pg_description d ON d.objoid = c.oid AND d.objsubid = 0
           WHERE c.relname IN ('support_kb_entries','support_handoffs','support_chat_turns',
                               'support_chat_sessions','support_chat_escalations',
                               'support_chat_messages','support_chat_customer_turns',
                               'support_notification_intents','support_socket_nonces','support_agent_presence')
             AND d.description LIKE 'Support AI centre: ensured by migrate_support_ai.ts%'`,
    expect: (r) => r.n === 10,
    detail: (r) =>
      `${r.n} of 10 annotated — the tables exist but migrate_support_ai did not put them there`,
  },
  {
    what: "live-chat authoritative status default and constraint",
    sql: `SELECT column_default,
                 (SELECT count(*)::int FROM pg_constraint c
                   JOIN pg_class t ON t.oid = c.conrelid
                  WHERE t.relname = 'support_chat_sessions' AND c.contype = 'c'
                    AND pg_get_constraintdef(c.oid) LIKE '%AI_ACTIVE%'
                    AND pg_get_constraintdef(c.oid) LIKE '%ESCALATION_PENDING%'
                    AND pg_get_constraintdef(c.oid) LIKE '%HUMAN_ACTIVE%'
                    AND pg_get_constraintdef(c.oid) LIKE '%RESOLVED%') AS checks
            FROM information_schema.columns
           WHERE table_name = 'support_chat_sessions' AND column_name = 'status'`,
    expect: (r) => Boolean(r?.column_default?.includes("AI_ACTIVE") && r.checks === 1),
    detail: (r) => `default=${r?.column_default ?? "missing"}, authoritative checks=${r?.checks ?? 0}`,
  },
  {
    what: "one escalation dossier per live-chat session",
    sql: `SELECT indexdef FROM pg_indexes WHERE indexname = 'support_chat_escalations_session_idx'`,
    expect: (r) => Boolean(r?.indexdef?.includes("UNIQUE") && r.indexdef.includes("session_id")),
    detail: (r) => `indexdef = ${r?.indexdef ?? "missing"}`,
  },
  {
    what: "live-chat message sequence and retry uniqueness",
    sql: `SELECT count(*)::int AS n FROM pg_indexes
           WHERE indexname IN ('support_chat_messages_seq_idx','support_chat_messages_token_idx')
             AND indexdef ILIKE '%UNIQUE%'`,
    expect: (r) => r.n === 2,
    detail: (r) => `found ${r.n} of 2 unique indexes`,
  },
  {
    what: "live-chat durable turn, notification, and socket replay indexes",
    sql: `SELECT count(*)::int AS n FROM pg_indexes
           WHERE indexname IN ('support_chat_customer_turns_token_idx',
                               'support_notification_intents_dedupe_idx')
             AND indexdef ILIKE '%UNIQUE%'`,
    expect: (r) => r.n === 2,
    detail: (r) => `found ${r.n} of 2 unique indexes`,
  },
  {
    /*
     * Customers quote this reference and agents search by it, so it must be unique.
     */
    what: "a handoff reference identifies exactly one request",
    sql: `SELECT indexdef FROM pg_indexes WHERE indexname = 'support_handoffs_reference_idx'`,
    expect: (r) => Boolean(r?.indexdef?.includes("UNIQUE")),
    detail: (r) => `indexdef = ${r?.indexdef ?? "missing"}`,
  },
  {
    /*
     * Performance only: the admin panel polls the waiting queue, oldest first.
     */
    what: "the handoff queue can be read without a full scan",
    sql: `SELECT count(*)::int AS n FROM pg_indexes
           WHERE indexname = 'support_handoffs_status_idx'`,
    expect: (r) => r.n === 1,
    detail: (r) => `found ${r.n} of 1`,
  },
  {
    /*
     * Mobile bearer auth. Not fatal at boot, but without it `POST /api/auth/token`
     * returns 503.
     */
    what: "refresh_tokens table",
    sql: `SELECT count(*)::int AS n FROM information_schema.tables
           WHERE table_name = 'refresh_tokens'`,
    expect: (r) => r.n === 1,
    detail: () => "table missing",
  },
  {
    /*
     * Rotation looks a token up by hash and takes the first row, so a duplicate digest
     * would refresh into the wrong account.
     */
    /*
     * Session inserts that use device_model are wrapped in try/catch, so a missing
     * column silently stops recording sessions.
     */
    /*
     * The cable and electricity discount keys were never applied at checkout, so they
     * must be absent. Passes if the setting was never configured.
     */
    what: "no inert cable/electricity discount rules remain",
    sql: `SELECT COALESCE(value, '{}') AS value FROM bank_controls
           WHERE key = 'biller_instant_discounts'`,
    expect: (r) => {
      if (!r) return true; // never configured
      try {
        const parsed = JSON.parse(r.value);
        return !parsed?.cable && !parsed?.electricity;
      } catch {
        // Unparseable values are inert on every read path, so they are left alone.
        return true;
      }
    },
    detail: (r) => `value = ${r?.value ?? "absent"}`,
  },
  {
    what: "active_sessions.device_model",
    sql: `SELECT count(*)::int AS n FROM information_schema.columns
           WHERE table_name = 'active_sessions' AND column_name = 'device_model'`,
    expect: (r) => r.n === 1,
    detail: () => "column missing",
  },
  {
    what: "the refresh_tokens token_hash unique constraint",
    sql: `SELECT count(*)::int AS n FROM pg_indexes
           WHERE tablename = 'refresh_tokens' AND indexdef ILIKE '%UNIQUE%'
             AND indexdef ILIKE '%token_hash%'`,
    expect: (r) => r.n >= 1,
    detail: (r) => `found ${r.n} unique index(es) on token_hash`,
  },
];

const child = spawn(process.execPath, [entry], {
  cwd: here,
  env: {
    ...process.env,
    /*
     * Production mode requires real provider URLs and a session secret. The migration
     * chain is the same in both modes.
     */
    NODE_ENV: "development",
    DATABASE_URL,
    PORT: String(20000 + (process.pid % 20000)),
    RESEND_API_KEY: "",
    TERMII_API_KEY: "",
  },
  stdio: ["ignore", "pipe", "pipe"],
});

let output = "";
let settled = false;

async function assertSchema() {
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  const failures = [];
  try {
    for (const expectation of EXPECTATIONS) {
      const { rows } = await client.query(expectation.sql);
      const row = rows[0] ?? {};
      if (expectation.expect(row)) {
        console.log(`  ✔ ${expectation.what}`);
      } else {
        failures.push(`${expectation.what} — ${expectation.detail(row)}`);
        console.error(`  ✖ ${expectation.what} — ${expectation.detail(row)}`);
      }
    }
  } finally {
    await client.end();
  }
  return failures;
}

function finish(code, message) {
  if (settled) return;
  settled = true;
  clearTimeout(timer);

  if (code !== 0) {
    child.kill("SIGKILL");
    console.error(`✖ boot against a real database failed: ${message}\n`);
    console.error("─── captured output ───");
    console.error(output.slice(-8000));
    process.exit(1);
  }

  console.log(`✔ booted against a real database — reached "${SUCCESS}"`);
  console.log("─── asserting the schema the migrations were meant to create ───");
  assertSchema()
    .then((failures) => {
      child.kill("SIGKILL");
      if (failures.length > 0) {
        console.error(`\n✖ ${failures.length} schema expectation(s) not met`);
        process.exit(1);
      }
      console.log("\n✔ every migration produced the objects it claims to");
      process.exit(0);
    })
    .catch((err) => {
      child.kill("SIGKILL");
      console.error(`✖ could not verify the schema: ${err.message}`);
      process.exit(1);
    });
}

function inspect(chunk) {
  output += chunk;
  if (!settled && output.includes(SUCCESS)) finish(0);
}

child.stdout.on("data", (d) => inspect(String(d)));
child.stderr.on("data", (d) => inspect(String(d)));

child.on("exit", (code) => {
  // A fatal migration that throws exits the process before it listens.
  if (!settled) finish(1, `process exited (code ${code}) before listening — a boot migration may have thrown`);
});

const timer = setTimeout(() => {
  finish(1, `timed out after ${TIMEOUT_MS}ms without reaching "${SUCCESS}"`);
}, TIMEOUT_MS);

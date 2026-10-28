/**
 * Boot the production bundle against a REAL database and assert the schema it created.
 *
 * ## Why this exists alongside verify-bundle.mjs
 *
 * `verify:bundle` points the bundle at a deliberately unreachable DATABASE_URL. That is
 * the right design for what it checks — that every module imports and the HTTP server
 * binds — and it means the check needs no database. But it also means the boot-time
 * migration chain never runs, so nothing in CI or on a developer's machine ever executes
 * it before a deploy does.
 *
 * Four of those migrations are FATAL: `app.ts` lets them throw and stop the boot, on the
 * grounds that serving money routes without idempotency, fraud monitoring, card
 * encryption or the subscription biller's uniqueness index is worse than an outage.
 * Being fatal is correct, and it is exactly why a bad one is a production outage rather
 * than a degraded feature: the container will not start, the deploy will hold the previous
 * deploy, and the symptom is "nothing deployed" rather than "something broke".
 *
 * So this runs the same artefact against a real Postgres, waits for it to listen, and
 * then asserts the objects the migrations were supposed to create. Migrations that
 * silently do nothing are a real failure mode — `ADD COLUMN IF NOT EXISTS` succeeds
 * whether or not the column was needed — so the assertions check the schema, not the
 * exit code.
 *
 * ## Usage
 *
 *     DATABASE_URL=postgres://user:pass@host:5432/db node verify-migrations.mjs
 *
 * The database is written to. Point it at a scratch database, never at production.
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
 * What the migrations must have produced.
 *
 * Written as queries against the catalogue rather than as "did the function throw",
 * because an idempotent migration returns success in both the case where it created
 * something and the case where it quietly matched nothing.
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
     * The single most important object in this list. It is what makes a duplicate
     * charge for one billing cycle impossible, and the engine's comments say so.
     * Partial, on outcome = 'CHARGED', so failed attempts and dunning retries are
     * unaffected.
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
     * The five 9PSB-mandatory fields collected from the customer. Without them the
     * submit route fails on a missing column, and the corporate submission falls
     * back to sending empty strings for fields 9PSB reject without naming.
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
     * The attribution key for QR money.
     *
     * A scanned or settled code is resolved to its owner by `sub_merchant_no`. If two
     * rows could share one, the lookup would resolve to two different users and the
     * only safe answer would be to refuse — the same dead end as an ambiguous account
     * number on an inbound credit. The uniqueness has to be in the database rather
     * than in whichever code path happens to insert, so it is asserted here.
     */
    what: "the qr_codes sub_merchant_no unique index",
    sql: `SELECT indexdef FROM pg_indexes WHERE indexname = 'qr_codes_sub_merchant_no_idx'`,
    expect: (r) => Boolean(r?.indexdef?.includes("UNIQUE")),
    detail: (r) => `indexdef = ${r?.indexdef ?? "missing"}`,
  },
  {
    // One 9PSB merchant identity per user. A second would split their codes across
    // two identities with nothing to say which is authoritative.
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
     * Vault withdrawals in flight. Without this table every vault withdrawal is refused —
     * the insert throws and the claim rolls back — so nobody loses money, but the feature
     * is dead and the only evidence is one `error` line in the boot log.
     */
    what: "vault_payouts table",
    sql: `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name = 'vault_payouts'`,
    expect: (r) => r.n === 1,
    detail: () => "table missing",
  },
  {
    /*
     * At most ONE payout in flight per vault, enforced by the database rather than by the
     * application claim that also enforces it. Two pending payouts for one vault would each
     * believe they held the principal, and cancelling one would restore money the other was
     * still going to pay out — a duplicate of the customer's savings.
     *
     * Both `UNIQUE` and the `pending` predicate are checked: a non-unique index of this name
     * would pass a presence test while enforcing nothing, and a TOTAL unique index would be the
     * wrong constraint, blocking a customer from ever withdrawing from the same vault twice.
     */
    what: "the one-pending-payout-per-vault unique index",
    sql: `SELECT indexdef FROM pg_indexes
           WHERE indexname = 'vault_payouts_one_pending_per_vault_idx'`,
    expect: (r) => Boolean(r?.indexdef?.includes("UNIQUE") && /pending/.test(r.indexdef)),
    detail: (r) => `indexdef = ${r?.indexdef ?? "missing"}`,
  },
  {
    /*
     * The two objects that make "one account number, one customer" a database property.
     *
     * Asserted here rather than trusted, because the first version of this constraint
     * shipped inside a migration that warned and continued when duplicates blocked it —
     * so on a database that had the defect the index simply never appeared, and the only
     * evidence was one line in a boot log. `UNIQUE` and the `is_active` predicate are
     * both checked: a non-unique index of the same name would pass a presence test while
     * enforcing nothing, and a TOTAL unique index would be the wrong constraint, blocking
     * reissue of a number whose retired row is kept as evidence.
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
     * The suspense account. It is written to from inside the webhook's async block —
     * after the provider has already been acked — so if the table is absent the first
     * unattributable credit is lost exactly as it was before this change, only with a
     * stack trace attached. That makes its existence a boot-time guarantee, not an
     * on-demand one.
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
     * Fin's four planning tables.
     *
     * These were created ONLY by runtime DDL on first use until `migrate_fin.ts` was
     * added — `ensureFinPlanningSchema()` from 13 call sites — which meant nothing on the
     * deploy path knew whether they existed. They are also absent from the Drizzle schema
     * on purpose (see the docblock in src/fin/schema.ts), so `push` would not have caught
     * it either. On a fresh database the first customer to open the Fin tab was the
     * migration, and a failure there showed up as a broken screen rather than a red deploy.
     */
    what: "fin planning tables (budgets, goals, memory, alerts)",
    sql: `SELECT count(*)::int AS n FROM information_schema.tables
           WHERE table_name IN ('fin_budgets','fin_goals','fin_memory','fin_alerts_sent')`,
    expect: (r) => r.n === 4,
    detail: (r) => `found ${r.n} of 4`,
  },
  {
    /*
     * That the MIGRATION created them, not the lazy path.
     *
     * This distinction is the whole point of asserting anything here. `runFinWatch()` is
     * scheduled during boot and calls `ensureFinPlanningSchema()`, so the four tables can
     * appear during this very run even if `runFinMigration()` threw on its first statement
     * — and a bare existence check above would pass while the migration was broken.
     *
     * `migrate_fin.ts` annotates each table with FIN_MIGRATION_MARKER and the lazy path in
     * `fin/schema.ts` never sets a comment, so the annotation is the one piece of evidence
     * only the migration can produce. If the marker text changes there, change it here.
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
     * `budgets.ts` upserts with ON CONFLICT (user_id, category), which is a syntax error
     * without this index — and without UNIQUE, "set my food budget to X" said twice becomes
     * two budgets and the customer is measured against whichever one is read first.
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
     * Fin's alert dedupe. The INSERT is the claim, so without UNIQUE two overlapping
     * sweeps both see no previous send and the customer is notified twice about the same
     * overspend — the exact failure `fin_alerts_sent` exists to prevent.
     */
    what: "one Fin alert per situation",
    sql: `SELECT indexdef FROM pg_indexes WHERE indexname = 'fin_alerts_sent_dedupe'`,
    expect: (r) => Boolean(r?.indexdef?.includes("UNIQUE")),
    detail: (r) => `indexdef = ${r?.indexdef ?? "missing"}`,
  },
  {
    /*
     * ── The Tier 2 pending clock ────────────────────────────────────────────
     *
     * Without `identity_pending_since` the reconciler falls back to `updated_at`, and that
     * fallback is exactly the bug that let a customer sit on "Under review" for a week:
     * `updated_at` is written by dozens of unrelated updates, each of which pushed the row
     * back inside the 30-minute poll cutoff AND reset the 72-hour stale alert. The customer
     * was therefore neither polled nor reported, and nothing looked broken.
     *
     * Asserted here because a missing column produces no error anywhere — the fallback is
     * silent by design, so the only symptom is a customer nobody hears about.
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
     * ── The delayed name change ─────────────────────────────────────────────
     *
     * A name change is armed into these four columns and applied an hour later by the
     * `name-change-promote` sweep. Without them the sweep's SELECT throws on every pass and
     * — worse — both write paths fail when a customer tries to change their name at all.
     *
     * Asserted because the columns exist in schema.ts, and a column that exists only in
     * schema.ts does not exist: deploys do not run drizzle-kit push.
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
     * Partial index on the due lookup. The sweep runs 720 times a day and asks only for the
     * handful of rows with a schedule armed; without this it is 720 full scans of `users`.
     */
    what: "the partial index the name-change sweep reads",
    sql: `SELECT indexdef FROM pg_indexes WHERE indexname = 'users_pending_name_due_idx'`,
    expect: (r) => Boolean(r?.indexdef?.includes("pending_name_effective_at IS NOT NULL")),
    detail: (r) => `indexdef = ${r?.indexdef ?? "missing"}`,
  },
  {
    /*
     * Partial index on the candidate read. PENDING is a handful of rows out of the whole
     * user table, and this is polled on a schedule with nobody watching the query plan.
     */
    what: "the pending-upgrade candidate index",
    sql: `SELECT indexdef FROM pg_indexes WHERE indexname = 'users_identity_pending_idx'`,
    expect: (r) => Boolean(r?.indexdef),
    detail: (r) => `indexdef = ${r?.indexdef ?? "missing"}`,
  },
  {
    /*
     * Every open upgrade must have a clock. A PENDING row with no
     * `identity_pending_since` is the precise state that made the original bug
     * undiagnosable — so rather than trusting the backfill ran, this counts.
     *
     * The reconciler now treats a missing clock as "very old" rather than excluding it, so
     * this is no longer fatal to the customer. It is still a sign the backfill missed rows.
     */
    what: "no open Tier 2 upgrade is missing its clock",
    sql: `SELECT count(*)::int AS n FROM users
           WHERE identity_status = 'PENDING' AND identity_pending_since IS NULL`,
    expect: (r) => r.n === 0,
    detail: (r) => `${r.n} PENDING upgrade(s) have no identity_pending_since`,
  },
  {
    /*
     * ── Support AI centre ───────────────────────────────────────────────────
     *
     * `support_kb_entries` is the assistant's trainable corpus and `support_handoffs` is
     * the queue of customers waiting for a person.
     *
     * Both fail quietly if absent, which is why they are asserted here. `findCuratedAnswers`
     * is deliberately written never to throw — an unreadable corpus degrades to the built-in
     * knowledge, because a support question answered from slightly stale documentation is
     * better than a support chat that returns a 500. That is the right behaviour at runtime
     * and it means a missing table produces no error anywhere: the assistant simply answers
     * as though nobody had ever trained it, and the admin console's saved entries appear to
     * have no effect.
     *
     * The handoff table failing is worse and just as quiet. A customer taps "Talk to a
     * human", and the only signal that nobody was told is the absence of a reply.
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
     * That migrate_support_ai created them. Same reasoning as the Fin marker above: the
     * marker is evidence only the migration can produce. If SUPPORT_AI_MIGRATION_MARKER
     * changes in src/migrate_support_ai.ts, change the prefix here.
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
     * The reference is what the customer quotes and what an agent searches for. Without
     * UNIQUE this does not fail on insert; it fails the day two handoffs collide and an
     * agent opens somebody else's request believing it is the one they were sent.
     */
    what: "a handoff reference identifies exactly one request",
    sql: `SELECT indexdef FROM pg_indexes WHERE indexname = 'support_handoffs_reference_idx'`,
    expect: (r) => Boolean(r?.indexdef?.includes("UNIQUE")),
    detail: (r) => `indexdef = ${r?.indexdef ?? "missing"}`,
  },
  {
    /*
     * The queue read is "who is still waiting, oldest first", polled by the admin panel.
     * Not a correctness risk — a sequential scan returns the same rows — but it is the
     * hottest read in the support console and the one that grows without bound.
     */
    what: "the handoff queue can be read without a full scan",
    sql: `SELECT count(*)::int AS n FROM pg_indexes
           WHERE indexname = 'support_handoffs_status_idx'`,
    expect: (r) => r.n === 1,
    detail: (r) => `found ${r.n} of 1`,
  },
  {
    /*
     * Mobile bearer authentication. Not fatal at boot — the app falls back to the
     * session cookie — but a missing table means `POST /api/auth/token` answers 503
     * forever, and the only evidence is one `error` line in the boot log.
     */
    what: "refresh_tokens table",
    sql: `SELECT count(*)::int AS n FROM information_schema.tables
           WHERE table_name = 'refresh_tokens'`,
    expect: (r) => r.n === 1,
    detail: () => "table missing",
  },
  {
    /*
     * UNIQUE on the token digest, and it has to be checked rather than assumed.
     *
     * Rotation finds a token BY ITS HASH and takes the first row. A non-unique index of
     * this name would pass a presence test while enforcing nothing, and two rows sharing
     * a digest would refresh into whichever account Postgres returned first. This is the
     * one object in the bearer-auth migration whose absence is a wrong-account bug rather
     * than a dead feature.
     */
    /*
     * The session device label. Not fatal at boot, but its absence is invisible in a
     * nastier way than most: the inserts that use it live inside `try {} catch (_) {}`
     * blocks in the login handlers, so a missing column does not break sign-in — it
     * silently stops recording sessions, and "Where you're signed in" empties out.
     */
    /*
     * The inert cable/electricity discount purge. Asserted as an ABSENCE, which is unusual
     * here but is the whole point: those keys were never applied at checkout, and while they
     * linger they read like configured discounts to anyone opening the admin editor.
     *
     * Written so it passes on a database that never had them, since "clean" and "never
     * configured" should both be acceptable.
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
        // Unparseable is left untouched on purpose — it is inert on every read path.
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
     * Development, deliberately. Production would demand real provider base URLs and a
     * 32-character session secret, and this check is about the migrations, not about
     * configuration. The migration chain is identical in both modes.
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
  // A fatal migration throwing is exactly this: exit before listening.
  if (!settled) finish(1, `process exited (code ${code}) before listening — a boot migration may have thrown`);
});

const timer = setTimeout(() => {
  finish(1, `timed out after ${TIMEOUT_MS}ms without reaching "${SUCCESS}"`);
}, TIMEOUT_MS);

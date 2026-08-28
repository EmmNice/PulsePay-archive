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
 * than a degraded feature: the container will not start, Railway will hold the previous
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

/**
 * What the migrations must have produced.
 *
 * Written as queries against the catalogue rather than as "did the function throw",
 * because an idempotent migration returns success in both the case where it created
 * something and the case where it quietly matched nothing.
 */
const EXPECTATIONS = [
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
    what: "fraud_alerts table (pre-existing fatal migration)",
    sql: `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name = 'fraud_alerts'`,
    expect: (r) => r.n === 1,
    detail: () => "table missing",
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

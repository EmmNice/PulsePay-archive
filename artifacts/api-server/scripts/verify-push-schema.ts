/**
 * Report whether the push migration has actually landed on a database.
 *
 * READ ONLY. Every statement is a SELECT against catalog views, so this is safe to point
 * at staging or production. It creates nothing, drops nothing and writes nothing.
 *
 *   DATABASE_URL=... pnpm run verify:push-schema
 *
 * ## Why this exists rather than a checklist of psql commands
 *
 * `runPushDevicesMigration` is deliberately NOT fatal: push is not a money path, so a
 * failure logs and the server keeps serving. That is the right call and it has a cost —
 * the failure is quiet. Something has to be able to answer "did it actually work?"
 * without reading boot logs that may already have rotated.
 *
 * It also checks the two constraints the application's correctness depends on, not just
 * that the tables exist. A `push_devices` without a UNIQUE index on `token` alone looks
 * completely healthy and silently breaks the shared-handset case: `savePushDevice` would
 * insert a second row instead of reassigning, and the previous customer's transaction
 * alerts would keep arriving on a handset somebody else is now using. That is a data
 * leak that no amount of "the table is there" would catch.
 *
 * Connection handling is borrowed from the app's own `dbConfig`, so TLS against RDS
 * resolves the same way here as it does in the server. A verifier that could not reach
 * the database the app reaches would be worse than nothing.
 */
import pg from "pg";
import {
  assertParseableConnectionString,
  describeTarget,
  resolveDatabaseUrl,
  resolveSsl,
} from "../src/dbConfig";
import {
  DEVICES_TABLE,
  LEGACY_TABLE,
  OUTBOX_TABLE,
  RECEIPTS_TABLE,
} from "../src/migrate_push_devices";

interface Check {
  name: string;
  /** What breaks if this is not satisfied. Printed only on failure. */
  matters: string;
  ok: boolean;
  detail: string;
}

const checks: Check[] = [];

function record(name: string, matters: string, ok: boolean, detail: string): void {
  checks.push({ name, matters, ok, detail });
}

async function main(): Promise<void> {
  /*
   * Read-only, so this one CAN take a differently-named variable without any risk — but it
   * still says which it used, because a verdict about the wrong database is worse than no
   * verdict.
   */
  if (!process.env.DATABASE_URL && !process.env.PRIMARY_DATABASE_URL) {
    const alt = Object.keys(process.env).find(
      (k) => /DATABASE_URL|POSTGRES_URL|PG_URL/i.test(k) && process.env[k],
    );
    if (alt) {
      console.log(`Using ${alt} (no DATABASE_URL set). This check is read-only.`);
      console.log("");
      process.env.DATABASE_URL = process.env[alt];
    }
  }

  const url = resolveDatabaseUrl(process.env);
  assertParseableConnectionString(url.connectionString);
  const { ssl, reason } = resolveSsl(url.connectionString, process.env);

  console.log(`Target : ${describeTarget(url.connectionString)}`);
  console.log(`Source : ${url.source}`);
  console.log(`TLS    : ${reason}`);
  console.log("");

  const pool = new pg.Pool({ connectionString: url.connectionString, ssl, max: 2 });

  try {
    await gather(pool);
  } finally {
    await pool.end();
  }

  report();
}

/**
 * Every check. Catalog queries only, so none of them throws on a database where the
 * tables are absent — that case has to produce a checklist, not an exception.
 */
async function gather(pool: pg.Pool): Promise<void> {
  {
    // ── tables ───────────────────────────────────────────────────────────────
    for (const table of [DEVICES_TABLE, OUTBOX_TABLE, RECEIPTS_TABLE]) {
      const { rows } = await pool.query<{ reg: string | null }>(
        "SELECT to_regclass($1)::text AS reg",
        [table],
      );
      record(
        `table ${table}`,
        "The migration has not run. Nothing can be delivered.",
        rows[0].reg !== null,
        rows[0].reg ?? "absent",
      );
    }

    const legacy = await pool.query<{ reg: string | null }>(
      "SELECT to_regclass($1)::text AS reg",
      [LEGACY_TABLE],
    );
    record(
      `legacy ${LEGACY_TABLE} removed`,
      "Harmless but stale — nothing reads it. The migration's DROP did not run.",
      legacy.rows[0].reg === null,
      legacy.rows[0].reg === null ? "gone" : "still present",
    );

    // ── the two constraints that matter ──────────────────────────────────────
    const { rows: indexes } = await pool.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes
       WHERE schemaname = 'public' AND tablename = ANY($1)`,
      [[DEVICES_TABLE, OUTBOX_TABLE, RECEIPTS_TABLE]],
    );
    const byName = new Map(indexes.map((i) => [i.indexname, i.indexdef]));

    const tokenIdx = byName.get(`idx_${DEVICES_TABLE}_token`);
    const tokenUnique = !!tokenIdx && /UNIQUE/i.test(tokenIdx);
    /*
     * On the token ALONE. Keyed per user instead, savePushDevice's ON CONFLICT (token)
     * would fail to reassign and the previous customer's row would survive — so their
     * transaction alerts would go to a handset now used by somebody else.
     */
    const tokenAlone = !!tokenIdx && /\(\s*token\s*\)/i.test(tokenIdx);
    record(
      "UNIQUE index on push_devices(token) alone",
      "SHARED HANDSET DATA LEAK: a device signed into by a second user keeps the first user's row, and that phone receives the first user's transaction alerts.",
      tokenUnique && tokenAlone,
      tokenIdx ?? "absent",
    );

    const dedupeIdx = byName.get(`idx_${OUTBOX_TABLE}_dedupe`);
    record(
      "UNIQUE index on push_outbox(dedupe_key)",
      "DUPLICATE NOTIFICATIONS: a replayed webhook enqueues a second time, because notifyUser relies on ON CONFLICT rather than a prior SELECT.",
      !!dedupeIdx && /UNIQUE/i.test(dedupeIdx),
      dedupeIdx ?? "absent",
    );

    record(
      "index for the worker's claim query",
      "Every drain does a sequential scan of the outbox. Correct, but it degrades as the table grows.",
      byName.has(`idx_${OUTBOX_TABLE}_due`),
      byName.get(`idx_${OUTBOX_TABLE}_due`) ?? "absent",
    );
    record(
      "index for the receipt sweep",
      "The receipt poll scans sequentially. Correct but slower over time.",
      byName.has(`idx_${RECEIPTS_TABLE}_created`),
      byName.get(`idx_${RECEIPTS_TABLE}_created`) ?? "absent",
    );

    // ── foreign keys ─────────────────────────────────────────────────────────
    const { rows: fks } = await pool.query<{
      table_name: string;
      column_name: string;
      foreign_table: string;
      delete_rule: string;
    }>(
      `SELECT tc.table_name,
              kcu.column_name,
              ccu.table_name AS foreign_table,
              rc.delete_rule
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu
              ON tc.constraint_name = kcu.constraint_name
         JOIN information_schema.constraint_column_usage ccu
              ON tc.constraint_name = ccu.constraint_name
         JOIN information_schema.referential_constraints rc
              ON tc.constraint_name = rc.constraint_name
        WHERE tc.constraint_type = 'FOREIGN KEY'
          AND tc.table_name = ANY($1)`,
      [[DEVICES_TABLE, OUTBOX_TABLE, RECEIPTS_TABLE]],
    );

    for (const [table, column, target] of [
      [DEVICES_TABLE, "user_id", "users"],
      [OUTBOX_TABLE, "user_id", "users"],
      [RECEIPTS_TABLE, "outbox_id", OUTBOX_TABLE],
    ] as const) {
      const fk = fks.find((f) => f.table_name === table && f.column_name === column);
      record(
        `${table}.${column} → ${target} ON DELETE CASCADE`,
        "A deleted account leaves rows behind, and a notification could be queued for a customer who no longer exists.",
        !!fk && fk.foreign_table === target && fk.delete_rule === "CASCADE",
        fk ? `→ ${fk.foreign_table} (${fk.delete_rule})` : "absent",
      );
    }

    // ── column types ─────────────────────────────────────────────────────────
    const { rows: cols } = await pool.query<{
      table_name: string;
      column_name: string;
      data_type: string;
    }>(
      `SELECT table_name, column_name, data_type
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = ANY($1)`,
      [[DEVICES_TABLE, OUTBOX_TABLE, "users"]],
    );
    const typeOf = (t: string, c: string): string | undefined =>
      cols.find((x) => x.table_name === t && x.column_name === c)?.data_type;

    const usersId = typeOf("users", "id");
    const devicesUser = typeOf(DEVICES_TABLE, "user_id");
    record(
      "push_devices.user_id matches users.id",
      "A type mismatch would have failed the migration outright; if it did not, joins may be doing an implicit cast.",
      !!usersId && usersId === devicesUser,
      `users.id=${usersId ?? "?"} / ${DEVICES_TABLE}.user_id=${devicesUser ?? "?"}`,
    );
    record(
      "push_outbox.data is jsonb",
      "Routing payloads would be stored as text and the client's tap target could not be read back reliably.",
      typeOf(OUTBOX_TABLE, "data") === "jsonb",
      String(typeOf(OUTBOX_TABLE, "data")),
    );

    /*
     * ── state, informational ─────────────────────────────────────────────────
     *
     * Guarded on the tables existing. Without the guard these queries throw on an
     * unmigrated database and the checklist never prints — so the one database you most
     * want a diagnosis of gives a single cryptic line about a missing relation instead of
     * a list of what is missing and why it matters.
     */
    const tablesPresent = checks
      .filter((c) => c.name.startsWith("table "))
      .every((c) => c.ok);

    if (!tablesPresent) {
      console.log("Current state");
      console.log("  (skipped — the tables do not exist yet)");
      console.log("");
      return;
    }

    console.log("Current state");
    const devices = await pool.query<{ live: string; disabled: string }>(
      `SELECT count(*) FILTER (WHERE disabled_at IS NULL) AS live,
              count(*) FILTER (WHERE disabled_at IS NOT NULL) AS disabled
         FROM ${DEVICES_TABLE}`,
    );
    console.log(
      `  devices        : ${devices.rows[0].live} live, ${devices.rows[0].disabled} disabled`,
    );

    const outbox = await pool.query<{ status: string; n: string }>(
      `SELECT status, count(*) AS n FROM ${OUTBOX_TABLE} GROUP BY status ORDER BY status`,
    );
    console.log(
      `  outbox         : ${
        outbox.rows.length === 0
          ? "empty"
          : outbox.rows.map((r) => `${r.status}=${r.n}`).join(", ")
      }`,
    );

    const receipts = await pool.query<{ n: string }>(
      `SELECT count(*) AS n FROM ${RECEIPTS_TABLE}`,
    );
    console.log(`  open receipts  : ${receipts.rows[0].n}`);

    /*
     * An abandoned row is a notification a customer never received. Surfaced because it
     * is the number somebody will ask about after a complaint, and nothing else reports
     * it.
     */
    const abandoned = await pool.query<{ n: string }>(
      `SELECT count(*) AS n FROM ${OUTBOX_TABLE} WHERE status = 'abandoned'`,
    );
    if (Number(abandoned.rows[0].n) > 0) {
      console.log(
        `  ⚠ abandoned    : ${abandoned.rows[0].n} — notifications that were never delivered`,
      );
    }
    console.log("");
  }
}

/** Print the checklist and set the exit code. Always runs, even on an empty database. */
function report(): void {
  const failed = checks.filter((c) => !c.ok);

  console.log("Checks");
  for (const c of checks) {
    console.log(`  ${c.ok ? "PASS" : "FAIL"}  ${c.name}`);
    if (!c.ok) console.log(`        found: ${c.detail}`);
  }
  console.log("");

  if (failed.length === 0) {
    console.log(`All ${checks.length} checks passed. The push schema is correctly applied.`);
    return;
  }

  console.log(`${failed.length} of ${checks.length} checks FAILED:`);
  for (const c of failed) {
    console.log(`\n  ${c.name}`);
    console.log(`    ${c.matters}`);
  }
  console.log("");
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(`\nverify-push-schema could not run: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});

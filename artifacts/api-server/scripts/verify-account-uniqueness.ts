/**
 * Ask the DATABASE whether one account number can still belong to two customers.
 *
 * WHY A SEPARATE SCRIPT AND NOT JUST A TEST
 * ─────────────────────────────────────────────────────────────────────────────
 * The tests prove the constraint works. They cannot prove it EXISTS in production,
 * because they run against a throwaway Postgres they created themselves. The first
 * attempt at this constraint shipped inside a migration that was allowed to warn and
 * continue when duplicates blocked it — so on every database that actually had the
 * defect, the index was never created, the boot log said so once, and nobody saw it.
 *
 * This script asks the real database three questions and exits non-zero on any of them,
 * so it can gate a release rather than decorate a log:
 *
 *   1. Does the unique index on active account numbers exist?
 *   2. Does the unique index on active accounts-per-customer exist?
 *   3. Are there any active duplicates right now?
 *
 * Read-only. It changes nothing and resolves nothing — `runAccountUniquenessMigration`
 * does the resolving, at boot. This only reports.
 *
 * Usage:
 *   pnpm --filter @workspace/api-server run verify:account-uniqueness
 */
import { pool } from "../src/db.js";
import {
  ACTIVE_ACCOUNT_NUMBER_INDEX,
  ACTIVE_USER_INDEX,
} from "../src/migrate_account_uniqueness.js";

interface Row {
  [k: string]: any;
}

async function main(): Promise<number> {
  const failures: string[] = [];

  // ── 1 & 2. The indexes, as the database reports them ──────────────────────
  const { rows: indexes } = await pool.query<Row>(
    `SELECT indexname, indexdef FROM pg_indexes
      WHERE tablename = 'virtual_accounts' AND indexname = ANY($1::text[]);`,
    [[ACTIVE_ACCOUNT_NUMBER_INDEX, ACTIVE_USER_INDEX]],
  );
  const byName = new Map(indexes.map((r) => [r.indexname as string, r.indexdef as string]));

  for (const name of [ACTIVE_ACCOUNT_NUMBER_INDEX, ACTIVE_USER_INDEX]) {
    const def = byName.get(name);
    if (!def) {
      failures.push(`MISSING INDEX ${name} — uniqueness is NOT enforced by the database.`);
      continue;
    }
    /*
     * Existing is not sufficient: a non-unique index of the same name would satisfy a
     * naive presence check while enforcing nothing at all. And it must be PARTIAL on
     * `is_active`, because a total unique index would be a different (and wrong)
     * constraint — retired rows are kept as financial evidence and must be allowed to
     * duplicate a number that has since been reissued.
     */
    if (!/CREATE UNIQUE INDEX/i.test(def)) {
      failures.push(`${name} exists but is NOT UNIQUE — it enforces nothing. Definition: ${def}`);
    }
    if (!/WHERE .*is_active/i.test(def)) {
      failures.push(
        `${name} is not scoped to active rows. Definition: ${def} — a total constraint would ` +
          "block reissuing a number whose old row is kept as evidence.",
      );
    }
    console.log(`✓ ${name}: ${def}`);
  }

  // ── 3. The data itself ────────────────────────────────────────────────────
  const { rows: dupNumbers } = await pool.query<Row>(`
    SELECT account_number,
           COUNT(*)                AS active_rows,
           COUNT(DISTINCT user_id) AS user_count,
           string_agg(DISTINCT provider, ',') AS providers
      FROM virtual_accounts
     WHERE is_active
     GROUP BY account_number
    HAVING COUNT(*) > 1
     ORDER BY account_number;
  `);
  for (const d of dupNumbers) {
    failures.push(
      `DUPLICATE NUMBER ${d.account_number}: ${d.active_rows} active row(s) across ` +
        `${d.user_count} customer(s), provider(s) ${d.providers}. Money sent here cannot be ` +
        "attributed and is being quarantined.",
    );
  }

  const { rows: dupUsers } = await pool.query<Row>(`
    SELECT user_id,
           COUNT(*) AS active_rows,
           string_agg(account_number, ',') AS numbers
      FROM virtual_accounts
     WHERE is_active
     GROUP BY user_id
    HAVING COUNT(*) > 1
     ORDER BY user_id;
  `);
  for (const d of dupUsers) {
    failures.push(
      `CUSTOMER ${d.user_id} holds ${d.active_rows} active accounts (${d.numbers}). ` +
        "Which one is shown to them depends on the query plan.",
    );
  }

  if (failures.length === 0) {
    console.log("\n✓ One active account number, one customer — enforced by PostgreSQL.");
    return 0;
  }

  console.error(`\n⛔ ${failures.length} problem(s):\n`);
  for (const f of failures) console.error(`  • ${f}`);
  console.error(
    "\nNext step: `pnpm --filter @workspace/api-server run accounts:audit` lists the conflicting " +
      "rows. Decide who keeps each number, retire the others, then redeploy so the migration can " +
      "create the index.",
  );
  return 1;
}

main()
  .then(async (code) => {
    await pool.end().catch(() => {});
    process.exit(code);
  })
  .catch(async (err) => {
    console.error("[verify:account-uniqueness] failed to run:", err?.message ?? err);
    await pool.end().catch(() => {});
    /*
     * Exit 1 on an error too. "I could not check" is not "it is fine" — a release gate
     * that passes when it cannot reach the database is not a gate.
     */
    process.exit(1);
  });

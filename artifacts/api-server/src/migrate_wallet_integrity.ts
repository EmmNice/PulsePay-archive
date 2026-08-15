/**
 * Database-level guards on the numbers that represent money.
 *
 * WHY THIS EXISTS
 * ─────────────────────────────────────────────────────────────────────────────
 * `POST /api/subscriptions` validated its amount as a bare `z.string()` and then
 * debited `balance - amount::numeric`. Two values got through:
 *
 *   "-500000"  Subtracting a negative number is a credit. The JS guard
 *              `currentBalance < amountNum` reads `0 < -500000` — false — so it
 *              passed. Verified against Postgres: ₦1,000 became ₦501,000.
 *
 *   "abc"      parseFloat gives NaN; every NaN comparison is false, so the same
 *              guard passed; `(NaN).toFixed(2)` is the STRING "NaN", and Postgres
 *              accepts that as a `numeric`. Postgres then orders NaN above every
 *              number, so `balance >= <any amount>` is true forever — every
 *              sufficiency check on that wallet passes from then on.
 *
 * The route and the recurring cron are both fixed in application code. This adds
 * the guard that does not depend on any of that being right: the database itself
 * now refuses to store a wallet balance or a subscription amount that is not a
 * sane number.
 *
 * HOW TO TEST FOR NaN IN POSTGRES — the intuitive way is wrong
 * ─────────────────────────────────────────────────────────────────────────────
 * `balance = balance` is the IEEE-754 trick, and it does NOT work here. Postgres
 * deliberately breaks from IEEE for `numeric` so that NaN can be indexed and
 * sorted: `'NaN'::numeric = 'NaN'::numeric` is TRUE, and `'NaN'::numeric >= 0` is
 * also TRUE because NaN sorts above every number. Both halves of the obvious
 * constraint pass for the one value we are trying to exclude.
 *
 * The test that works is `balance <> 'NaN'::numeric` — precisely because equality
 * holds, inequality is false for NaN and true for every real number.
 *
 * Every statement is idempotent, so this is safe to run repeatedly.
 *
 * WHY `NOT VALID`
 * ─────────────────────────────────────────────────────────────────────────────
 * A plain ADD CONSTRAINT scans the whole table and fails the boot if any existing
 * row violates it. `NOT VALID` skips that scan while still enforcing the check on
 * every INSERT and UPDATE from now on — which is exactly the requirement: block
 * the exploit without letting historical data stop the deploy. Any violating rows
 * are reported below so an operator can look at them deliberately; there is no
 * correct value to silently rewrite a NaN balance to.
 */
import { pool } from "./db.js";

export interface IntegrityConstraint {
  table: string;
  name: string;
  /** SQL boolean expression that every row must satisfy. */
  check: string;
  /** Why it exists, for the operator reading a constraint violation in a log. */
  reason: string;
}

export const CONSTRAINTS: IntegrityConstraint[] = [
  {
    table: "wallets",
    name: "wallets_balance_is_a_sane_amount",
    // NOT `balance = balance`: see the note on NaN in the file docblock.
    check: "balance <> 'NaN'::numeric AND balance >= 0",
    reason:
      "A wallet balance must be a real, non-negative number. NaN passes every >= comparison in Postgres, which would make the account spend without limit.",
  },
  {
    table: "subscriptions",
    name: "subscriptions_amount_is_positive",
    check: "amount <> 'NaN'::numeric AND amount > 0",
    reason:
      "A subscription amount is charged on every cycle. A negative one is a standing credit; a NaN one poisons the wallet balance.",
  },
];

/** `ALTER TABLE ... ADD CONSTRAINT ... NOT VALID`, skipped if already present. */
export function addConstraintSql(c: IntegrityConstraint): string {
  return `
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = '${c.name}'
      ) THEN
        ALTER TABLE ${c.table}
          ADD CONSTRAINT ${c.name} CHECK (${c.check}) NOT VALID;
      END IF;
    END $$;
  `;
}

/** Counts rows that would violate the constraint, so they can be reported. */
export function violationCountSql(c: IntegrityConstraint): string {
  return `SELECT count(*)::int AS n FROM ${c.table} WHERE NOT (${c.check})`;
}

export async function runWalletIntegrityMigration(): Promise<void> {
  for (const c of CONSTRAINTS) {
    // Report before adding, so the number reflects what was already there rather
    // than what the constraint has since prevented.
    try {
      const { rows } = await pool.query(violationCountSql(c));
      const n = Number(rows[0]?.n ?? 0);
      if (n > 0) {
        console.error(
          `[WalletIntegrity] CRITICAL: ${n} row(s) in ${c.table} violate ${c.name}. ${c.reason} ` +
            `These rows predate the constraint and need manual review — they are NOT being rewritten.`,
        );
      }
    } catch (e: any) {
      // A missing table on a fresh database is not an error worth failing on.
      console.warn(`[WalletIntegrity] Could not count violations on ${c.table}: ${e?.message}`);
    }

    await pool.query(addConstraintSql(c));
  }
  console.log(
    `[WalletIntegrity] ${CONSTRAINTS.length} money-column constraint(s) in place (balance/amount must be real, non-negative numbers).`,
  );
}

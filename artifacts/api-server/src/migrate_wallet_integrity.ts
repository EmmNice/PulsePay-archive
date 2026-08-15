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

/**
 * The credit marker must be unique, or a wallet can be credited twice.
 *
 * Three separate code paths can credit a card funding: the Flutterwave webhook,
 * the browser redirect callback, and `POST /api/wallet/fund-card/verify`. All three
 * derive the same marker from `creditNoteTag()` and all three checked it with
 *
 *     SELECT id FROM transactions WHERE note = <marker> LIMIT 1
 *
 * followed by an INSERT. Under READ COMMITTED that is not exclusion: two paths
 * running together both read "not credited" and both credit. The wallet row lock
 * each one takes serialises the *writes*, but both had already decided.
 *
 * Unifying the marker string (done earlier) fixed the mismatch between paths. It
 * did not make the check atomic. A unique index does: the second INSERT raises
 * 23505 and the caller treats that as "already credited", which is the same
 * technique `uniq_bill_refund_ref` already uses for bill refunds.
 *
 * Partial, because `note` is a free-text narration on ordinary transactions —
 * "Paid Netflix subscription" legitimately repeats. Only the machine-generated
 * `<kind>_ref:<reference>` markers are constrained.
 */
export const CREDIT_MARKER_INDEX = {
  name: "uniq_transactions_credit_marker",
  table: "transactions",
  column: "note",
  predicate: "note LIKE '%\\_ref:%'",
};

export function createCreditMarkerIndexSql(): string {
  return `
    CREATE UNIQUE INDEX IF NOT EXISTS ${CREDIT_MARKER_INDEX.name}
      ON ${CREDIT_MARKER_INDEX.table} (${CREDIT_MARKER_INDEX.column})
      WHERE ${CREDIT_MARKER_INDEX.predicate};
  `;
}

/** Rows that would collide, so a pre-existing double credit is reported not hidden. */
export function duplicateMarkerCountSql(): string {
  return `
    SELECT count(*)::int AS n FROM (
      SELECT ${CREDIT_MARKER_INDEX.column}
        FROM ${CREDIT_MARKER_INDEX.table}
       WHERE ${CREDIT_MARKER_INDEX.predicate}
       GROUP BY ${CREDIT_MARKER_INDEX.column}
      HAVING count(*) > 1
    ) dupes
  `;
}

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

  /*
   * The unique credit marker. Unlike the CHECK constraints above there is no
   * NOT VALID equivalent for an index — it either builds or it does not — so a
   * pre-existing duplicate would make this throw. Report it and carry on: the
   * application code is correct without the index, and a deploy should not fail
   * because of a historical double credit that needs a human anyway.
   */
  try {
    const { rows } = await pool.query(duplicateMarkerCountSql());
    const dupes = Number(rows[0]?.n ?? 0);
    if (dupes > 0) {
      console.error(
        `[WalletIntegrity] CRITICAL: ${dupes} credit marker(s) appear on more than one transaction. ` +
          `That is a wallet credited twice for one payment. The unique index cannot be created until ` +
          `these are reconciled — investigate before trusting balances.`,
      );
    } else {
      await pool.query(createCreditMarkerIndexSql());
    }
  } catch (e: any) {
    console.error(`[WalletIntegrity] Credit-marker index not created: ${e?.message}`);
  }

  console.log(
    `[WalletIntegrity] ${CONSTRAINTS.length} money-column constraint(s) in place (balance/amount must be real, non-negative numbers).`,
  );
}

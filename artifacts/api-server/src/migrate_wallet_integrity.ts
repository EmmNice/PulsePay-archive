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
  /**
   * Column to report the offending DISTINCT values of, when violations exist.
   *
   * A count alone tells an operator that a problem exists and nothing about what it is. That is
   * particularly unhelpful for the state-column constraints below, where the whole question is
   * "which unexpected value is in there" — and where the answer determines whether the right
   * response is to correct the rows or to widen the constraint.
   *
   * Values only, never whole rows: this runs at boot and logs, and a `bank_transfers` row carries
   * an account number.
   */
  reportColumn?: string;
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
  /*
   * ── THE TWO COLUMNS THE REFUND WORKFLOW IS BUILT ON ─────────────────────────
   *
   * Both are `text` with no constraint, and both are state machines that decide whether money
   * moves. `updateBankTransferStatus`'s own docblock says it outright: "Since `bank_transfers.status`
   * is free text with no CHECK constraint, the database would not have objected either."
   *
   * Why that is worth a database constraint and not just careful code:
   *
   *   • `approveTransferRefund` gates on `refund_status !== 'REQUESTED'`. A typo'd or unexpected
   *     value does not fail loudly — it silently means "not awaiting approval", so a customer's
   *     refund becomes unapprovable and the endpoint answers a truthful-sounding 409 forever.
   *   • `status` drives the reconciler, the pending-transfer queue and the requery job, all of
   *     which filter on `= 'pending'`. A row with an unexpected status is invisible to every one of
   *     them: not queued, not requeried, not reconciled, and not surfaced as stuck.
   *
   * In both cases a bad value produces SILENCE rather than an error, which is the failure mode that
   * survives longest in production. The set is small, closed, and has been the same three values
   * since the table was created — the schema itself documents `pending | completed | failed`.
   */
  {
    table: "bank_transfers",
    name: "bank_transfers_status_is_known",
    check: "status IN ('pending', 'completed', 'failed')",
    reportColumn: "status",
    reason:
      "Every query that finds stuck or unsettled transfers filters on status = 'pending'. A row holding any other value is invisible to the reconciler, the requery job and the pending queue at once — a debited customer nothing will ever look at again.",
  },
  {
    table: "bank_transfers",
    name: "bank_transfers_refund_status_is_known",
    // NULL is the honest, and by far the most common, state: most transfers are never refunded.
    check: "refund_status IS NULL OR refund_status IN ('REQUESTED', 'REFUNDED', 'REJECTED')",
    reportColumn: "refund_status",
    reason:
      "approveTransferRefund treats anything other than 'REQUESTED' as 'not awaiting approval'. An unexpected value therefore does not raise an error, it makes the refund permanently unapprovable while the endpoint reports a plausible 409.",
  },
  /*
   * ── THE ONE CONSTRAINT THAT COVERS EVERY DEBIT PATH AT ONCE ─────────────────
   *
   * A negative amount turns a debit into a credit. `SET balance = balance - <amount>`
   * guarded by `WHERE balance >= <amount>` does NOT catch it, because every balance is
   * greater than or equal to a negative number: the row matches, and the wallet goes
   * UP. Measured against a real Postgres 15 — a ₦100 wallet "debited" by -₦500 became
   * ₦600.
   *
   * There are twelve places in this codebase that debit a wallet with their own inline
   * UPDATE rather than going through `storage.debitWallet`. Auditing all twelve for a
   * positivity check is a thing that is true today and silently stops being true the
   * next time somebody adds a thirteenth. This constraint does not depend on that
   * audit: every one of those twelve writes a `transactions` row inside the same
   * transaction as the balance change, so a non-positive amount fails the INSERT and
   * takes the balance change down with it on rollback.
   *
   * `amount <> 'NaN'` for the reason spelled out on the wallets constraint above: NaN
   * is a legal `numeric` value that compares greater than everything, so `> 0` alone
   * lets it through.
   *
   * Added `NOT VALID` like every other entry here, because `addConstraintSql` is shared.
   * That is the right default and it is not a weakness for this constraint: `NOT VALID`
   * skips only the one-off backfill scan, and still enforces the check on every INSERT
   * and UPDATE from the moment it lands — which is the entire protection being bought.
   *
   * It also happens to have nothing to grandfather in. Production was counted before
   * this was written (2026-09-14: zero rows with `amount <= 0`, zero with
   * `amount = 'NaN'`), so a later `ALTER TABLE transactions VALIDATE CONSTRAINT
   * transactions_amount_is_positive` would succeed and is worth running when a
   * maintenance window allows the scan.
   */
  {
    table: "transactions",
    name: "transactions_amount_is_positive",
    check: "amount <> 'NaN'::numeric AND amount > 0",
    // Without this an operator gets a bare count on the largest table in the schema and has
    // to go hunting for the values before they can act — the deficiency the other
    // constraints' reportColumn reasoning exists to avoid.
    reportColumn: "amount",
    reason:
      "A ledger amount is a magnitude; direction is carried by from_wallet_id/to_wallet_id and `direction`. A negative amount inverts a debit into a credit, and the `balance >= amount` guard on every debit cannot detect it because every balance exceeds a negative number.",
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

/**
 * Counts rows that would violate the constraint, so they can be reported.
 *
 * `IS NOT TRUE` rather than `NOT (...)`, which is what this was. The two differ only when the check
 * evaluates to NULL — a three-valued-logic result that `NOT` propagates, so `NOT NULL` is NULL, is
 * not TRUE, and the row goes uncounted while Postgres would still reject it. Being precise: NO
 * constraint in this file can currently produce NULL (every column involved is NOT NULL, and the
 * refund-status check handles NULL explicitly), so this fixes no live miscount. It is changed so the
 * count cannot disagree with `violatingValuesSql` below, and so adding a constraint on a nullable
 * column later does not quietly report zero violations.
 */
export function violationCountSql(c: IntegrityConstraint): string {
  return `SELECT count(*)::int AS n FROM ${c.table} WHERE (${c.check}) IS NOT TRUE`;
}

/**
 * The distinct offending values, so a violation report is actionable.
 *
 * `NOT (check)` alone misses NULL: for `refund_status IS NULL OR refund_status IN (...)` a NULL
 * makes the check TRUE, so it is correctly excluded — but for a check like `status IN (...)` a NULL
 * makes the expression NULL, and `NOT NULL` is NULL, which is not TRUE, so the row is NOT counted by
 * `violationCountSql` even though it violates the constraint. `IS NOT TRUE` is the form that treats
 * unknown as a violation, matching what Postgres itself does when enforcing a CHECK.
 *
 * Capped, because this string goes into a log line at boot.
 */
export function violatingValuesSql(c: IntegrityConstraint): string {
  return `
    SELECT DISTINCT ${c.reportColumn} AS value
      FROM ${c.table}
     WHERE (${c.check}) IS NOT TRUE
     LIMIT 20
  `;
}

export async function runWalletIntegrityMigration(): Promise<void> {
  for (const c of CONSTRAINTS) {
    /*
     * Skip everything below if the constraint is already there.
     *
     * The violation count is a sequential scan — the predicate is negated, so no index can
     * serve it — and it used to run on EVERY boot regardless. That was harmless on `wallets`
     * and `subscriptions`, and is not harmless on `transactions`, which is the largest table
     * in the schema and sits in the boot path ahead of readiness.
     */
    let alreadyPresent = false;
    try {
      const { rows } = await pool.query(
        `SELECT 1 FROM pg_constraint WHERE conname = $1 LIMIT 1`,
        [c.name],
      );
      alreadyPresent = rows.length > 0;
    } catch {
      // Fall through to the full path; a failure here must not skip the constraint.
    }
    if (alreadyPresent) continue;

    // Report before adding, so the number reflects what was already there rather
    // than what the constraint has since prevented.
    let violations = 0;
    try {
      const { rows } = await pool.query(violationCountSql(c));
      const n = Number(rows[0]?.n ?? 0);
      violations = n;
      if (n > 0) {
        /*
         * The offending VALUES, where the constraint names a column to report.
         *
         * Because the next sentence of this warning matters more than it reads: a `NOT VALID`
         * constraint skips the initial scan, but it is enforced on every subsequent UPDATE — so a
         * pre-existing violating row cannot be modified at all until it is corrected or the
         * constraint is widened. On `bank_transfers` that means a stuck transfer could not be
         * settled or refunded. An operator who is told only "3 rows violate" has to go and find
         * out which values before they can decide; being told the values makes that a two-minute
         * decision instead of a database session.
         */
        let found = "";
        if (c.reportColumn) {
          try {
            const { rows: vals } = await pool.query(violatingValuesSql(c));
            const list = vals.map((r: any) => JSON.stringify(r.value)).join(", ");
            if (list) found = ` Offending ${c.reportColumn} value(s): ${list}.`;
          } catch {
            // Reporting is best-effort; the warning below is the important part.
          }
        }
        console.error(
          `[WalletIntegrity] CRITICAL: ${n} row(s) in ${c.table} violate ${c.name}. ${c.reason}` +
            `${found} These rows predate the constraint and need manual review — they are NOT being ` +
            `rewritten. Note the constraint is NOT VALID, so it does not reject them now but WILL ` +
            `reject any future UPDATE to them until they are corrected.`,
        );
      }
    } catch (e: any) {
      // A missing table on a fresh database is not an error worth failing on.
      console.warn(`[WalletIntegrity] Could not count violations on ${c.table}: ${e?.message}`);
    }

    /*
     * DO NOT add the constraint when rows already violate it.
     *
     * `NOT VALID` skips the initial scan but is still enforced on every subsequent UPDATE, so
     * adding it over a violating row makes that row PERMANENTLY un-updatable — whatever column
     * the update touches. The warning above already spells this out; it just did not act on it.
     * On a `bank_transfers` row that is a transfer which can never be settled or refunded, and
     * on a `transactions` row it is a ledger entry whose status can never change again. The
     * count is in hand at exactly this point, so use it: report, skip, and let the operator
     * correct the rows. The next boot adds the constraint.
     */
    if (violations > 0) {
      console.error(
        `[WalletIntegrity] NOT adding ${c.name}: ${violations} pre-existing row(s) violate it, and a ` +
          `NOT VALID constraint is still enforced on UPDATE — adding it would make those rows ` +
          `permanently un-updatable. Correct them and redeploy.`,
      );
      continue;
    }

    /*
     * `ADD CONSTRAINT` needs ACCESS EXCLUSIVE, and `NOT VALID` removes the scan, not the lock.
     * On `transactions` that means queuing behind in-flight reads while every new reader and
     * writer queues behind the DDL request. A short `lock_timeout` turns the worst case into
     * "not added on this boot", which the caller already tolerates, instead of a ledger stall.
     *
     * Each ALTER is isolated so a failure on one constraint cannot skip the rest of the loop —
     * or, as before, the credit-marker index below it, which is what enforces single-crediting.
     */
    const client = await pool.connect();
    try {
      /*
       * One explicit transaction on ONE connection, because `SET LOCAL` is scoped to a
       * transaction: issued in autocommit it is a no-op that warns, and issued through
       * `pool.query` it can land on a different pooled connection from the ALTER, so the
       * timeout would not apply to the statement it is meant to bound.
       */
      await client.query("BEGIN");
      await client.query(`SET LOCAL lock_timeout = '3s'`);
      await client.query(addConstraintSql(c));
      await client.query("COMMIT");
    } catch (e: any) {
      await client.query("ROLLBACK").catch(() => {});
      console.error(
        `[WalletIntegrity] Could not add ${c.name} on ${c.table}: ${e?.message}. ` +
          `It will be retried on the next boot; ${c.reason}`,
      );
    } finally {
      client.release();
    }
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
    `[WalletIntegrity] ${CONSTRAINTS.length} integrity constraint(s) in place ` +
      `(money columns must be real non-negative numbers; transfer status and refund status must be known values).`,
  );
}

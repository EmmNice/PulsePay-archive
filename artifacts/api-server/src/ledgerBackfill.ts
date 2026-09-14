/**
 * Replay recorded history into the double-entry journal.
 * ═════════════════════════════════════════════════════════════════════════════
 *
 * ## The rule this module is built around
 *
 * It does not invent transactions. Every journal entry it writes is derived from a row
 * that already exists in `transactions`, using the same classification function the live
 * trigger uses — `ledger_post_transaction`, called here rather than reimplemented, so the
 * backfill cannot classify history differently from the way the product classifies today.
 *
 * ## What happens to money the old records cannot explain
 *
 * After every recorded transaction has been replayed, a wallet's derived liability
 * balance may still not equal its stored `wallets.balance`. That difference is real: it is
 * money the previous single-sided ledger could not account for. Wallet 1's ₦5,000
 * `CONTINUITY_BREAK` is exactly this — "between rows 13 and 17 the balance fell by 5000
 * with no row".
 *
 * There are three things one could do with such a residual, and only one of them is
 * honest:
 *
 *   1. Silently adjust `wallets.balance` to match the journal. That changes a customer's
 *      money to make the books look tidy. Absolutely not.
 *   2. Manufacture plausible-looking transactions to explain it. That is forging records.
 *   3. Post it once, against `equity:opening_balance`, labelled as an unexplained opening
 *      residual, and report every one of them.
 *
 * This does (3). The customer's balance is untouched, the journal balances, and the
 * quantity of history we cannot explain becomes a number somebody has to look at rather
 * than a silence. `equity:opening_balance` is a confession, not an explanation, and the
 * report says so.
 *
 * ## Idempotency
 *
 * Every posting is keyed on a deterministic `ref` (`tx:<id>`, `opening:wallet:<id>`) which
 * is UNIQUE in `ledger_transactions`, so running this twice posts nothing the second time.
 * The `applied_migrations` guard exists only to avoid a full-table scan on every boot, not
 * because a second run would be unsafe.
 */
import { pool } from "./db.js";

export const BACKFILL_MIGRATION_NAME = "double_entry_ledger_backfill_v1";

export const GUARD_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS applied_migrations (
    name text PRIMARY KEY,
    applied_at timestamp NOT NULL DEFAULT now()
  )`;

export interface WalletResidual {
  walletId: number;
  storedMinor: number;
  derivedMinor: number;
  residualMinor: number;
}

export interface BackfillReport {
  alreadyApplied: boolean;
  transactionsSeen: number;
  transactionsPosted: number;
  transactionsSkipped: number;
  unmappedEntries: number;
  unmappedTypes: string[];
  walletsWithResidual: WalletResidual[];
  /**
   * Wallets whose derived balance STILL disagrees with the stored one after the opening
   * entries were posted. This is the backfill's real post-condition: it must be empty, and
   * a non-empty list is why the transaction is rolled back.
   */
  walletsStillDisagreeing: WalletResidual[];
  openingResidualTotalMinor: number;
  trialBalanceMinor: number;
}

/**
 * Anything a `SELECT`/`INSERT` can run against — the live pool, a pool client, or a test
 * harness. Kept structural so the backfill can be exercised without a real deployment.
 */
export interface BackfillQueryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[]; rowCount?: number | null }>;
}

/** Replay every recorded transaction. Safe to call repeatedly. */
export async function replayRecordedTransactions(
  db: BackfillQueryable,
): Promise<{ seen: number; posted: number }> {
  /*
   * Ordered by id so the journal's own sequence follows the order the money actually
   * moved. Nothing depends on it arithmetically — each pair is self-balancing — but an
   * operator reading the journal alongside `transactions` should not have to sort it.
   *
   * Batched rather than one statement per row: 200-odd rows today, but this has to stay
   * usable when it is 200,000.
   */
  const { rows } = await db.query(
    `SELECT id FROM transactions ORDER BY id ASC`,
  );
  let posted = 0;
  const BATCH = 500;
  for (let i = 0; i < rows.length; i += BATCH) {
    const slice = rows.slice(i, i + BATCH).map((r) => Number(r.id));
    const res = await db.query(
      `SELECT SUM(CASE WHEN ledger_post_transaction(t) > 0 THEN 1 ELSE 0 END)::int AS posted
         FROM unnest($1::bigint[]) AS t`,
      [slice],
    );
    posted += Number(res.rows[0]?.posted ?? 0);
  }
  return { seen: rows.length, posted };
}

/**
 * Compare each wallet's stored balance against the balance the journal derives for it.
 *
 * `wallets.balance` is authoritative for spending, so this is asking "how much of the
 * customer's money can the recorded history account for?" — not "is the customer's
 * balance right?".
 */
export async function computeWalletResiduals(db: BackfillQueryable): Promise<WalletResidual[]> {
  const { rows } = await db.query(`
    SELECT w.id AS wallet_id,
           ROUND(w.balance * 100)::bigint AS stored_minor,
           COALESCE(b.balance_minor, 0)::bigint AS derived_minor
      FROM wallets w
      LEFT JOIN ledger_accounts a ON a.code = 'liability:wallet:' || w.id
      LEFT JOIN ledger_account_balances b ON b.account_id = a.id
     WHERE w.currency = 'NGN'
     ORDER BY w.id
  `);
  return rows
    .map((r) => ({
      walletId: Number(r.wallet_id),
      storedMinor: Number(r.stored_minor),
      derivedMinor: Number(r.derived_minor),
      residualMinor: Number(r.stored_minor) - Number(r.derived_minor),
    }))
    .filter((r) => r.residualMinor !== 0);
}

/**
 * Post the unexplained residual for one wallet as a labelled opening balance.
 *
 * A positive residual (stored above derived) debits `equity:opening_balance` and credits
 * the customer — the customer holds money the records cannot source. A negative residual
 * is the reverse. Both are one entry, both are labelled `opening_imbalance`, and both are
 * reported.
 */
export async function postOpeningResidual(
  db: BackfillQueryable,
  residual: WalletResidual,
): Promise<boolean> {
  const amount = Math.abs(residual.residualMinor);
  if (amount === 0) return false;

  const { rows } = await db.query(
    `
    WITH wallet_acc AS (
      /*
       * allow_negative = true, matching the live poster exactly. This argument was false,
       * and the disagreement was not cosmetic: ledger_account_id returns the existing row
       * for a code that is already present, so whichever of the two creates the account wins
       * PERMANENTLY and the poster's true is ignored from then on. The accounts the backfill
       * creates are precisely those of wallets whose history produced no postable rows — the
       * ones most likely to drift — and on those, a later posted debit that took the DERIVED
       * balance below zero made ledger_assert_not_negative raise check_violation INSIDE
       * the customer's money transaction. A real payment failed because the accounting mirror
       * had a gap in its own history, which is the one thing the poster's long comment says
       * must never happen. Reproduced on 2026-09-14; see ledger-adversarial-gaps.test.ts.
       */
      SELECT ledger_account_id(
        'liability:wallet:' || $1::text, 'LIABILITY', 'NGN', 'CUSTOMER', $1::text, true
      ) AS id
    ), equity_acc AS (
      SELECT ledger_account_id(
        'equity:opening_balance', 'EQUITY', 'NGN', 'PLATFORM', NULL, true
      ) AS id
    ), earliest AS (
      /*
       * Dated to just before the wallet's first recorded movement, because that is what an
       * opening balance IS. Falls back to now() for a wallet with no history at all.
       */
      SELECT COALESCE(MIN(created_at) - interval '1 second', now()) AS at
        FROM transactions
       WHERE from_wallet_id = $1::int OR to_wallet_id = $1::int
    )
    SELECT ledger_post_pair(
      'opening:wallet:' || $1::text,
      'opening_imbalance',
      (SELECT at FROM earliest),
      'wallets',
      $1::text,
      CASE WHEN $2::bigint > 0 THEN (SELECT id FROM equity_acc) ELSE (SELECT id FROM wallet_acc) END,
      CASE WHEN $2::bigint > 0 THEN (SELECT id FROM wallet_acc) ELSE (SELECT id FROM equity_acc) END,
      $3::bigint,
      'NGN',
      jsonb_build_object(
        'reason', 'unexplained residual after replaying every recorded transaction',
        'stored_minor', $4::bigint,
        'derived_from_journal_minor', $5::bigint,
        'residual_minor', $2::bigint,
        'note', 'This is an admission that the pre-existing single-sided records cannot '
             || 'account for this money. It is NOT a reconstructed transaction.'
      )
    ) AS txn_id
    `,
    [
      residual.walletId,
      residual.residualMinor,
      amount,
      residual.storedMinor,
      residual.derivedMinor,
    ],
  );
  return Number(rows[0]?.txn_id ?? 0) > 0;
}

/** Whole-book assertion: every debit in the journal is matched by a credit. */
export async function trialBalanceMinor(db: BackfillQueryable): Promise<number> {
  const { rows } = await db.query(`
    SELECT COALESCE(SUM(CASE WHEN direction = 'DEBIT' THEN amount_minor ELSE -amount_minor END), 0)::bigint AS diff
      FROM ledger_entries
  `);
  return Number(rows[0]?.diff ?? 0);
}

async function unmappedSummary(
  db: BackfillQueryable,
): Promise<{ count: number; types: string[] }> {
  const { rows } = await db.query(`
    SELECT COALESCE(metadata->>'txn_type', 'unknown') AS txn_type, count(*)::int AS n
      FROM ledger_transactions
     WHERE metadata->>'unmapped' = 'true'
     GROUP BY 1 ORDER BY n DESC
  `);
  return {
    count: rows.reduce((a, r) => a + Number(r.n), 0),
    types: rows.map((r) => String(r.txn_type)),
  };
}

/** Run the whole backfill against an arbitrary connection. Exposed for tests and ops. */
export async function runBackfillOn(db: BackfillQueryable): Promise<Omit<BackfillReport, "alreadyApplied">> {
  const replay = await replayRecordedTransactions(db);
  const residualsBefore = await computeWalletResiduals(db);

  let openingTotal = 0;
  for (const r of residualsBefore) {
    const did = await postOpeningResidual(db, r);
    if (did) openingTotal += Math.abs(r.residualMinor);
  }

  const unmapped = await unmappedSummary(db);
  const trial = await trialBalanceMinor(db);
  /*
   * Recomputed AFTER the opening entries, so a non-empty list here is a genuine failure.
   *
   * This was computed and then never read — the report returned `residualsBefore` and the
   * commit gate looked at the trial balance, which is identically zero because
   * `ledger_post_pair` only ever writes balanced pairs. So the backfill's only guard could
   * not fail for anything the backfill could actually get wrong. This is the real
   * post-condition: every wallet the journal now derives must agree with its stored
   * balance, because that is precisely what the opening entries were posted to achieve.
   */
  const residualsAfter = await computeWalletResiduals(db);

  return {
    transactionsSeen: replay.seen,
    transactionsPosted: replay.posted,
    transactionsSkipped: replay.seen - replay.posted,
    unmappedEntries: unmapped.count,
    unmappedTypes: unmapped.types,
    walletsWithResidual: residualsBefore,
    walletsStillDisagreeing: residualsAfter,
    openingResidualTotalMinor: openingTotal,
    trialBalanceMinor: trial,
  };
}

/**
 * Boot entry point. Claims `applied_migrations` so the scan happens once.
 *
 * Not fatal on failure, matching every other migration here: an incomplete journal is a
 * reporting problem, and refusing to boot over it would turn that into an outage while
 * the money paths themselves are unaffected.
 */
export async function runLedgerBackfill(): Promise<BackfillReport> {
  const client = await pool.connect();
  const empty: BackfillReport = {
    alreadyApplied: true,
    transactionsSeen: 0,
    transactionsPosted: 0,
    transactionsSkipped: 0,
    unmappedEntries: 0,
    unmappedTypes: [],
    walletsWithResidual: [],
    walletsStillDisagreeing: [],
    openingResidualTotalMinor: 0,
    trialBalanceMinor: 0,
  };
  try {
    await client.query(GUARD_TABLE_SQL);
    await client.query("BEGIN");
    const claim = await client.query(
      "INSERT INTO applied_migrations (name) VALUES ($1) ON CONFLICT (name) DO NOTHING RETURNING name",
      [BACKFILL_MIGRATION_NAME],
    );
    if (claim.rowCount === 0) {
      await client.query("ROLLBACK");
      return empty;
    }
    const report = await runBackfillOn(client as unknown as BackfillQueryable);
    /*
     * TWO gates, because the obvious one cannot fail.
     *
     * `trialBalanceMinor !== 0` was the only check here, and it is unfalsifiable: every
     * write goes through `ledger_post_pair`, which inserts exactly two entries of equal
     * amount and opposite direction, so the sum is identically zero no matter what the
     * backfill misclassified, dropped or attributed to the wrong wallet. It is kept because
     * it costs nothing and would catch an entry written by some future path that bypasses
     * the primitive — but it is not the post-condition.
     *
     * The post-condition is that no wallet's derived balance disagrees with its stored one.
     * The opening entries exist precisely to close those gaps, so anything still open
     * afterwards means the replay did not do what it claimed.
     */
    if (report.trialBalanceMinor !== 0) {
      await client.query("ROLLBACK");
      throw new Error(
        `Ledger backfill produced an unbalanced journal (debits - credits = ${report.trialBalanceMinor} kobo) — rolled back.`,
      );
    }
    if (report.walletsStillDisagreeing.length > 0) {
      await client.query("ROLLBACK");
      const worst = report.walletsStillDisagreeing
        .slice(0, 5)
        .map((r) => `wallet ${r.walletId}: stored ${r.storedMinor} vs derived ${r.derivedMinor} kobo`)
        .join("; ");
      throw new Error(
        `Ledger backfill left ${report.walletsStillDisagreeing.length} wallet(s) whose derived balance ` +
          `does not equal the stored balance after opening entries were posted — rolled back. ${worst}`,
      );
    }
    await client.query("COMMIT");
    console.log(
      `[Ledger] Backfill complete: ${report.transactionsPosted}/${report.transactionsSeen} transactions posted, ` +
        `${report.walletsWithResidual.length} wallet(s) needed a labelled opening residual ` +
        `(${(report.openingResidualTotalMinor / 100).toFixed(2)} NGN unexplained), ` +
        `${report.unmappedEntries} unmapped entr(ies)${report.unmappedTypes.length ? " [" + report.unmappedTypes.join(", ") + "]" : ""}.`,
    );
    return { ...report, alreadyApplied: false };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

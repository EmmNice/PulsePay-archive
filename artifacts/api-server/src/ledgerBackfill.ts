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
  walletsStillDisagreeing: WalletResidual[];
  openingResidualTotalMinor: number;
  trialBalanceMinor: number;
}

export interface BackfillQueryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[]; rowCount?: number | null }>;
}

export async function replayRecordedTransactions(
  db: BackfillQueryable,
): Promise<{ seen: number; posted: number }> {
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

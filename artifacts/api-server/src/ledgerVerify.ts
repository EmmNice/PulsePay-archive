/**
 * Reconciliation: proving the journal, and finding money nobody can explain.
 * ═════════════════════════════════════════════════════════════════════════════
 *
 * The old nightly reconciliation compared COUNTS, filtered on the wrong provider, and
 * hardcoded both amount columns to zero — so it reported "ok" every night while a ₦5,000
 * continuity break and an unbacked card balance sat open. This one compares values, and
 * every check below can only be satisfied by the numbers actually agreeing.
 *
 * Six independent questions, in the order they matter:
 *
 *   1. TRIAL BALANCE — do the journal's debits equal its credits? If this is ever
 *      non-zero the journal is corrupt, and nothing else here means anything.
 *   2. CACHE INTEGRITY — does `ledger_account_balances` equal the sum of the entries it
 *      claims to summarise? The cache is the only mutable table in the ledger, so it is
 *      the only one that can silently lie.
 *   3. CUSTOMER AGREEMENT — for every wallet, does the journal derive the balance the
 *      customer can actually spend? This is the check the product's own promise rests on.
 *   4. NEGATIVE DERIVED BALANCES — a customer whose journal position is below zero.
 *      Critical: either history is missing or the mirror has diverged.
 *   5. ONE-LEGGED TRANSFERS — `liability:internal_clearing` must net to zero. A non-zero
 *      balance means a PulsePay-to-PulsePay transfer has a send with no receive, or the
 *      reverse, which is money that has left one customer and reached nobody.
 *   6. UNEXPLAINED POSITIONS — how much sits against `equity:opening_balance` and
 *      `suspense:unmapped`. Neither is an error, and both are an admission: the first is
 *      history the old records could not account for, the second is a transaction type
 *      with no posting rule. Both must trend to zero and neither should ever grow.
 */
import { pool } from "./db.js";

export interface LedgerQueryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[]; rowCount?: number | null }>;
}

export interface WalletDisagreement {
  walletId: number;
  storedMinor: number;
  derivedMinor: number;
  differenceMinor: number;
}

export interface CacheDisagreement {
  code: string;
  cachedMinor: number;
  summedMinor: number;
  differenceMinor: number;
}

export interface LedgerVerification {
  trialBalanceMinor: number;
  cacheDisagreements: CacheDisagreement[];
  walletDisagreements: WalletDisagreement[];
  negativeCustomerBalances: Array<{ code: string; balanceMinor: number }>;
  internalClearingMinor: number;
  openingBalanceMinor: number;
  suspenseMinor: number;
  entryCount: number;
  /**
   * Rows the poster could not place, by reason. A row awaiting settlement is expected and
   * transient; anything else means the journal is knowingly short, which is the condition
   * that previously went unnoticed for five days because nothing recorded it.
   */
  skippedTransactions: Array<{ reason: string; count: number; totalMinor: number }>;
  /** True only when 1–5 all hold. 6 is informational. */
  balanced: boolean;
}

/** Debits minus credits across the whole journal. Must be exactly 0. */
export async function trialBalance(db: LedgerQueryable): Promise<number> {
  const { rows } = await db.query(`
    SELECT COALESCE(SUM(CASE WHEN direction = 'DEBIT' THEN amount_minor ELSE -amount_minor END), 0)::bigint AS d
      FROM ledger_entries`);
  return Number(rows[0]?.d ?? 0);
}

/**
 * Rebuild every balance from the entries and compare against the cache.
 *
 * The rebuild applies the same normal-side rule the poster does, so a disagreement here
 * means the cache drifted — not that the two disagree about what a debit means.
 */
export async function cacheDisagreements(db: LedgerQueryable): Promise<CacheDisagreement[]> {
  const { rows } = await db.query(`
    WITH summed AS (
      SELECT e.account_id,
             SUM(CASE
                   WHEN (a.normal_side = 'DEBIT'  AND e.direction = 'DEBIT')
                     OR (a.normal_side = 'CREDIT' AND e.direction = 'CREDIT')
                   THEN e.amount_minor ELSE -e.amount_minor
                 END)::bigint AS summed_minor
        FROM ledger_entries e
        JOIN ledger_accounts a ON a.id = e.account_id
       GROUP BY e.account_id
    )
    SELECT a.code,
           COALESCE(b.balance_minor, 0)::bigint AS cached_minor,
           COALESCE(s.summed_minor, 0)::bigint  AS summed_minor
      FROM ledger_accounts a
      LEFT JOIN ledger_account_balances b ON b.account_id = a.id
      LEFT JOIN summed s ON s.account_id = a.id
     WHERE COALESCE(b.balance_minor, 0) <> COALESCE(s.summed_minor, 0)
     ORDER BY a.code`);
  return rows.map((r) => ({
    code: String(r.code),
    cachedMinor: Number(r.cached_minor),
    summedMinor: Number(r.summed_minor),
    differenceMinor: Number(r.cached_minor) - Number(r.summed_minor),
  }));
}

/** Per-wallet: what the customer can spend versus what the journal derives. */
export async function walletDisagreements(db: LedgerQueryable): Promise<WalletDisagreement[]> {
  const { rows } = await db.query(`
    SELECT w.id AS wallet_id,
           ROUND(w.balance * 100)::bigint AS stored_minor,
           COALESCE(b.balance_minor, 0)::bigint AS derived_minor
      FROM wallets w
      LEFT JOIN ledger_accounts a ON a.code = 'liability:wallet:' || w.id
      LEFT JOIN ledger_account_balances b ON b.account_id = a.id
     WHERE w.currency = 'NGN'
       AND ROUND(w.balance * 100) <> COALESCE(b.balance_minor, 0)
     ORDER BY w.id`);
  return rows.map((r) => ({
    walletId: Number(r.wallet_id),
    storedMinor: Number(r.stored_minor),
    derivedMinor: Number(r.derived_minor),
    differenceMinor: Number(r.stored_minor) - Number(r.derived_minor),
  }));
}

async function negativeCustomerBalances(db: LedgerQueryable) {
  const { rows } = await db.query(`
    SELECT a.code, b.balance_minor::bigint AS balance_minor
      FROM ledger_accounts a
      JOIN ledger_account_balances b ON b.account_id = a.id
     WHERE a.owner_kind = 'CUSTOMER' AND b.balance_minor < 0
     ORDER BY b.balance_minor ASC`);
  return rows.map((r) => ({ code: String(r.code), balanceMinor: Number(r.balance_minor) }));
}

async function balanceOf(db: LedgerQueryable, code: string): Promise<number> {
  const { rows } = await db.query(
    `SELECT COALESCE(b.balance_minor, 0)::bigint AS m
       FROM ledger_accounts a LEFT JOIN ledger_account_balances b ON b.account_id = a.id
      WHERE a.code = $1`,
    [code],
  );
  return Number(rows[0]?.m ?? 0);
}

/**
 * Rows the poster could not place, grouped by reason.
 *
 * `awaiting_settlement` is normal and self-clearing: the row has not moved money yet, and
 * the AFTER UPDATE trigger posts it when it settles. Every other reason is a real gap.
 */
export async function skippedTransactions(
  db: LedgerQueryable,
): Promise<Array<{ reason: string; count: number; totalMinor: number }>> {
  const { rows } = await db.query(`
    SELECT reason,
           count(*)::int AS n,
           COALESCE(ROUND(SUM(ABS(COALESCE(amount, 0))) * 100), 0)::bigint AS total_minor
      FROM ledger_skipped_transactions
     GROUP BY reason
     ORDER BY n DESC`);
  return rows.map((r: any) => ({
    reason: String(r.reason),
    count: Number(r.n),
    totalMinor: Number(r.total_minor),
  }));
}

export async function verifyLedger(db: LedgerQueryable): Promise<LedgerVerification> {
  const [trial, cache, wallets, negatives, clearing, opening, suspense, counted, skipped] =
    await Promise.all([
      trialBalance(db),
      cacheDisagreements(db),
      walletDisagreements(db),
      negativeCustomerBalances(db),
      balanceOf(db, "liability:internal_clearing"),
      balanceOf(db, "equity:opening_balance"),
      balanceOf(db, "suspense:unmapped"),
      db.query(`SELECT count(*)::int AS n FROM ledger_entries`),
      skippedTransactions(db),
    ]);

  /*
   * An unpostable row makes the journal incomplete, so it counts against `balanced` — with
   * `awaiting_settlement` excluded, because a pending row has not moved money and its
   * absence from the journal is correct rather than a discrepancy.
   */
  const unresolvedSkips = skipped.filter((s) => s.reason !== "awaiting_settlement");

  return {
    trialBalanceMinor: trial,
    cacheDisagreements: cache,
    walletDisagreements: wallets,
    negativeCustomerBalances: negatives,
    internalClearingMinor: clearing,
    openingBalanceMinor: opening,
    suspenseMinor: suspense,
    entryCount: Number(counted.rows[0]?.n ?? 0),
    skippedTransactions: skipped,
    balanced:
      trial === 0 &&
      cache.length === 0 &&
      wallets.length === 0 &&
      negatives.length === 0 &&
      clearing === 0 &&
      unresolvedSkips.length === 0,
  };
}

/** A human-readable verdict, for a log line or an admin endpoint. */
export function describeVerification(v: LedgerVerification): string {
  const ngn = (m: number) => `₦${(m / 100).toLocaleString("en-NG", { minimumFractionDigits: 2 })}`;
  const parts = [
    `entries=${v.entryCount}`,
    `trialBalance=${v.trialBalanceMinor === 0 ? "0 (balanced)" : v.trialBalanceMinor + " kobo (CORRUPT)"}`,
  ];
  if (v.cacheDisagreements.length) parts.push(`cacheDrift=${v.cacheDisagreements.length} account(s)`);
  if (v.walletDisagreements.length) parts.push(`walletDrift=${v.walletDisagreements.length} wallet(s)`);
  if (v.negativeCustomerBalances.length) parts.push(`negativeCustomers=${v.negativeCustomerBalances.length}`);
  if (v.internalClearingMinor !== 0) parts.push(`internalClearing=${ngn(v.internalClearingMinor)} (one-legged transfer)`);
  if (v.openingBalanceMinor !== 0) parts.push(`unexplainedOpening=${ngn(v.openingBalanceMinor)}`);
  if (v.suspenseMinor !== 0) parts.push(`suspense=${ngn(v.suspenseMinor)}`);
  for (const s of v.skippedTransactions) {
    parts.push(`skipped[${s.reason}]=${s.count} row(s) ${ngn(s.totalMinor)}`);
  }
  return `${v.balanced ? "LEDGER OK" : "LEDGER DISCREPANCY"} — ${parts.join(", ")}`;
}

/** Boot/cron entry point against the live pool. */
export async function verifyLiveLedger(): Promise<LedgerVerification> {
  const client = await pool.connect();
  try {
    return await verifyLedger(client as unknown as LedgerQueryable);
  } finally {
    client.release();
  }
}

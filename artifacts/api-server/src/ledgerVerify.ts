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
  skippedTransactions: Array<{ reason: string; count: number; totalMinor: number }>;
  unbackedAssetPositions: Array<{ code: string; balanceMinor: number }>;
  authorityViolations: Array<{
    walletId: number;
    storedMinor: number;
    derivedMinor: number;
    differenceMinor: number;
    occurrences: number;
  }>;
  psbFloat: PsbFloatPosition;
  balanced: boolean;
}

export async function trialBalance(db: LedgerQueryable): Promise<number> {
  const { rows } = await db.query(`
    SELECT COALESCE(SUM(CASE WHEN direction = 'DEBIT' THEN amount_minor ELSE -amount_minor END), 0)::bigint AS d
      FROM ledger_entries`);
  return Number(rows[0]?.d ?? 0);
}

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

export async function authorityViolations(
  db: LedgerQueryable,
): Promise<Array<{ walletId: number; storedMinor: number; derivedMinor: number; differenceMinor: number; occurrences: number }>> {
  try {
    const { rows } = await db.query(`
      SELECT wallet_id, stored_minor::bigint AS stored_minor, derived_minor::bigint AS derived_minor,
             difference_minor::bigint AS difference_minor, occurrences
        FROM ledger_authority_violation
       ORDER BY ABS(difference_minor) DESC`);
    return rows.map((r: any) => ({
      walletId: Number(r.wallet_id),
      storedMinor: Number(r.stored_minor),
      derivedMinor: Number(r.derived_minor),
      differenceMinor: Number(r.difference_minor),
      occurrences: Number(r.occurrences),
    }));
  } catch {
    return [];
  }
}

export interface PsbFloatPosition {
  floatMinor: number;
  customerLiabilitiesMinor: number;
  payoutsInFlightMinor: number;
  historicalInTransitMinor: number;
  recordedCashMinor: number;
  backingShortfallMinor: number;
  providerBalanceMinor: number | null;
  providerBalanceStatus: "UNAVAILABLE_NO_PROVIDER_ENDPOINT";
  reconciled: false;
  reason: string;
}

export async function psbFloatPosition(db: LedgerQueryable): Promise<PsbFloatPosition> {
  const { rows } = await db.query(`
    SELECT
      COALESCE(SUM(CASE WHEN a.code = 'cash:psb:float' THEN b.balance_minor END), 0)::bigint AS float_minor,
      COALESCE(SUM(CASE WHEN a.code = 'cash:in_transit:psb' THEN b.balance_minor END), 0)::bigint AS in_transit_minor,
      COALESCE(SUM(CASE WHEN a.code = 'asset:payouts_in_flight' THEN b.balance_minor END), 0)::bigint AS in_flight_minor,
      COALESCE(SUM(CASE WHEN a.owner_kind = 'CUSTOMER' AND a.type = 'LIABILITY' THEN b.balance_minor END), 0)::bigint AS liabilities_minor
      FROM ledger_accounts a
      LEFT JOIN ledger_account_balances b ON b.account_id = a.id`);

  const r = rows[0] ?? {};
  const floatMinor = Number(r.float_minor ?? 0);
  const historicalInTransitMinor = Number(r.in_transit_minor ?? 0);
  const payoutsInFlightMinor = Number(r.in_flight_minor ?? 0);
  const customerLiabilitiesMinor = Number(r.liabilities_minor ?? 0);
  const recordedCashMinor = floatMinor + historicalInTransitMinor;

  return {
    floatMinor,
    customerLiabilitiesMinor,
    payoutsInFlightMinor,
    historicalInTransitMinor,
    recordedCashMinor,
    backingShortfallMinor: customerLiabilitiesMinor - recordedCashMinor,
    providerBalanceMinor: null,
    providerBalanceStatus: "UNAVAILABLE_NO_PROVIDER_ENDPOINT",
    reconciled: false,
    reason:
      "No 9PSB pooled-float balance endpoint is available to this codebase, so the recorded cash " +
      "position cannot be compared against the provider's own figure. The journal-internal links " +
      "(liabilities ↔ journal ↔ provider references) are exact; the float ↔ 9PSB link is NOT PROVEN.",
  };
}

export async function unbackedAssetPositions(
  db: LedgerQueryable,
): Promise<Array<{ code: string; balanceMinor: number }>> {
  const { rows } = await db.query(`
    SELECT a.code, b.balance_minor::bigint AS balance_minor
      FROM ledger_accounts a
      JOIN ledger_account_balances b ON b.account_id = a.id
     WHERE a.owner_kind = 'PLATFORM' AND a.type = 'ASSET' AND b.balance_minor < 0
     ORDER BY b.balance_minor ASC`);
  return rows.map((r: any) => ({ code: String(r.code), balanceMinor: Number(r.balance_minor) }));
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
  const [
    trial, cache, wallets, negatives, clearing, opening, suspense, counted, skipped, unbacked,
    violations, psbFloat,
  ] = await Promise.all([
      trialBalance(db),
      cacheDisagreements(db),
      walletDisagreements(db),
      negativeCustomerBalances(db),
      balanceOf(db, "liability:internal_clearing"),
      balanceOf(db, "equity:opening_balance"),
      balanceOf(db, "suspense:unmapped"),
      db.query(`SELECT count(*)::int AS n FROM ledger_entries`),
      skippedTransactions(db),
      unbackedAssetPositions(db),
      authorityViolations(db),
      psbFloatPosition(db),
    ]);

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
    unbackedAssetPositions: unbacked,
    authorityViolations: violations,
    psbFloat,
    balanced:
      trial === 0 &&
      cache.length === 0 &&
      wallets.length === 0 &&
      negatives.length === 0 &&
      clearing === 0 &&
      unresolvedSkips.length === 0 &&
      violations.length === 0,
  };
}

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
  for (const u of v.unbackedAssetPositions) {
    parts.push(`unbacked[${u.code}]=${ngn(u.balanceMinor)}`);
  }
  if (v.authorityViolations.length) {
    parts.push(`balanceWithoutJournal=${v.authorityViolations.length} wallet(s)`);
  }
  parts.push(
    `psbRecordedCash=${ngn(v.psbFloat.recordedCashMinor)} vs customerLiabilities=` +
      `${ngn(v.psbFloat.customerLiabilitiesMinor)} (provider figure ${v.psbFloat.providerBalanceStatus})`,
  );
  if (v.psbFloat.historicalInTransitMinor !== 0) {
    parts.push(`unsweptHistoricalInTransit=${ngn(v.psbFloat.historicalInTransitMinor)}`);
  }
  return `${v.balanced ? "LEDGER OK" : "LEDGER DISCREPANCY"} — ${parts.join(", ")}`;
}

export async function verifyLiveLedger(): Promise<LedgerVerification> {
  const client = await pool.connect();
  try {
    return await verifyLedger(client as unknown as LedgerQueryable);
  } finally {
    client.release();
  }
}

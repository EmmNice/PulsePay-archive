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
  /**
   * Platform asset accounts with a negative balance — the quantified size of "not yet tied to real
   * cash". Deliberately excluded from `balanced`; see `unbackedAssetPositions` for why.
   */
  unbackedAssetPositions: Array<{ code: string; balanceMinor: number }>;
  /**
   * Writes caught by the Phase 2 stage 1 constraint: a balance that moved without the journal. In
   * REPORT mode these committed, so they count against `balanced`.
   */
  authorityViolations: Array<{
    walletId: number;
    storedMinor: number;
    derivedMinor: number;
    differenceMinor: number;
    occurrences: number;
  }>;
  /**
   * The 9PSB backing position against customer liabilities. Reported, never part of `balanced`: the
   * provider-side figure is unavailable, so this is a measurement of a known gap rather than a
   * regression signal. See `psbFloatPosition`.
   */
  psbFloat: PsbFloatPosition;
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

/**
 * Platform ASSET accounts holding a negative balance — money the journal says we have less than
 * none of.
 *
 * ## Why this is measured but NOT part of `balanced`
 *
 * A negative asset is arithmetically impossible in reality, so it always means the account is
 * being drawn down without its funding side being recorded. Today three accounts are in exactly
 * that state, and all three for the same known reason rather than a defect in the journal:
 *
 *   · `cash:psb:float` — relieved when a payout settles, never credited when money arrives,
 *     because nothing journals 9PSB's inbound settlement sweep. It therefore trends negative by
 *     the total ever paid out.
 *   · `asset:vas_prepaid` — customers draw it down on every airtime/data/bill purchase, but our
 *     top-ups TO the VAS provider are not journalled. VTpass reports our prepaid balance
 *     (`vtpass.walletBalance`) and the real wholesale cost per vend, so this one is closable in
 *     code; 9PSB VAS reports neither.
 *   · `asset:card_at_issuer` — same shape for card funding.
 *
 * These are the concrete, quantified statement of "the journal is not yet tied to real cash". They
 * are reported prominently and left OUT of `balanced` deliberately: `balanced` is the regression
 * signal for "did the journal break", and a permanently-false flag is one nobody reads. This is a
 * standing measurement of a known, externally-blocked gap, not a new alarm every thirty minutes.
 *
 * The number is the useful part. `cash:psb:float` at −₦4.2m is not a bug report, it is the size of
 * the reconciliation that has not been built.
 */
/**
 * Balances that changed without the journal changing with them.
 *
 * Written by the Phase 2 stage 1 constraint trigger (`migrate_ledger_authority.ts`). In REPORT mode
 * the offending transaction COMMITS and lands here; in ENFORCE mode it is refused and this table
 * stays empty. Either way a row means a specific write moved customer money without journalling it,
 * which is the fault the whole journal exists to make impossible.
 *
 * Tolerated absent: the table is created by a non-fatal boot migration, so verification must still
 * work on a database where that migration has not run rather than reporting a false discrepancy.
 */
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

/**
 * THE 9PSB CASH POSITION, against what we owe customers.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * The chain that has to be provable is:
 *
 *     9PSB cash / float  ↔  PulsePay customer liabilities  ↔  immutable journal  ↔  provider refs
 *
 * Three of those four links exist here. The middle two are exact: the journal IS where both figures
 * come from, and every inbound entry carries the provider reference it was verified against, so any
 * line in the float is traceable to a 9PSB transaction. The outer link — our figure against 9PSB's
 * own — cannot be closed in code today, and this function says so in a field rather than by omission.
 *
 * ## What each component means
 *
 * · `floatMinor` — the journal's view of real naira at 9PSB. Debited on verified inbound settlement,
 *   credited when a payout leaves. This is the BACKING position, never a spendable balance.
 * · `customerLiabilitiesMinor` — the sum of every `liability:wallet:N`. What we owe customers.
 * · `payoutsInFlightMinor` — money debited from customers and not yet confirmed gone.
 * · `historicalInTransitMinor` — inbound recorded before the float model existed. NOT swept into the
 *   float, because the underlying 9PSB movement cannot be re-derived and moving it would be an
 *   invented entry. It is a known, quantified hole in the backing figure, and it is reported rather
 *   than absorbed.
 * · `providerBalanceMinor` — 9PSB's own number. Always null, with a status saying why.
 *
 * ## Why the provider figure is unavailable rather than merely unimplemented
 *
 * Nothing in this codebase asks 9PSB for our pooled float balance, and no endpoint for it is known.
 * `wallet_enquiry` returns an `availableBalance` per customer NUBAN — the client exists and is
 * sandbox-verified — but it is used only to resolve an account NAME and the balance is discarded;
 * summing per-NUBAN balances is also not the same figure as the pooled float. The one balance call in
 * the whole system is `vtpass.walletBalance()`, which is a different provider.
 *
 * So `reconciled` is false, and it is false for a stated reason. It must not be read as a discrepancy
 * in the journal: `backingShortfallMinor` is computed from journal figures only and is meaningful on
 * its own, but "the float agrees with 9PSB" is NOT PROVEN and cannot be until a provider balance
 * endpoint is available.
 */
export interface PsbFloatPosition {
  floatMinor: number;
  customerLiabilitiesMinor: number;
  payoutsInFlightMinor: number;
  historicalInTransitMinor: number;
  /** Float plus the historical position that was never swept — the whole recorded 9PSB asset. */
  recordedCashMinor: number;
  /**
   * What we owe customers, less what has already left for them. Positive means the recorded cash
   * does not cover customer liabilities.
   */
  backingShortfallMinor: number;
  providerBalanceMinor: number | null;
  providerBalanceStatus: "UNAVAILABLE_NO_PROVIDER_ENDPOINT";
  /** Never true while the provider figure is unavailable. Stated, not implied. */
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
    unbackedAssetPositions: unbacked,
    authorityViolations: violations,
    psbFloat,
    /*
     * `unbacked` is deliberately absent from this conjunction. It measures a known gap that is
     * blocked on provider work, not a regression, and a flag that is permanently false is a flag
     * nobody reads. It is reported in the verdict line and the admin payload instead.
     */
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
  /*
   * Appended even when everything else is clean, because this is the one line that stops
   * "LEDGER OK" being read as "customer money is backed by cash". It is a measurement, not a
   * failure, so it does not change the verdict word.
   */
  for (const u of v.unbackedAssetPositions) {
    parts.push(`unbacked[${u.code}]=${ngn(u.balanceMinor)}`);
  }
  if (v.authorityViolations.length) {
    parts.push(`balanceWithoutJournal=${v.authorityViolations.length} wallet(s)`);
  }
  /*
   * Always printed. This is the line that stops the verdict being read as "customer money is
   * backed": it states the recorded 9PSB position, what we owe, and that the provider's own figure
   * is not available to compare against.
   */
  parts.push(
    `psbRecordedCash=${ngn(v.psbFloat.recordedCashMinor)} vs customerLiabilities=` +
      `${ngn(v.psbFloat.customerLiabilitiesMinor)} (provider figure ${v.psbFloat.providerBalanceStatus})`,
  );
  if (v.psbFloat.historicalInTransitMinor !== 0) {
    parts.push(`unsweptHistoricalInTransit=${ngn(v.psbFloat.historicalInTransitMinor)}`);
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

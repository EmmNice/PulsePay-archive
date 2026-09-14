/**
 * ADVERSARIAL GAPS — the paths the existing ledger suites do not reach.
 * ═════════════════════════════════════════════════════════════════════════════════════
 *
 * `ledger-overspend-invariant.test.ts` (25 cases), `ledger-double-entry.test.ts` (58) and
 * `scripts/ledger-adversarial.cjs` (44, real concurrency) were all re-run against a real
 * PostgreSQL 15.18 on 2026-09-14 and all pass. This file exists because passing those is
 * not the same as holding the invariant, and three gaps survive them:
 *
 *  1. THE PRECISION GATE IS BYPASSABLE BY EXPONENT NOTATION, and the customer is charged
 *     MORE than they submitted. `decimalPlacesOf` returns 0 for any string containing
 *     `e`, by documented design, deferring to "the caller's range checks" — but the
 *     caller's only range check is a LOWER bound (`>= MINIMUM_TRANSFER_NGN`). So
 *     `"1004.999e0"` passes `decimalPlacesOf(amount) > 2`, and `parsed.toFixed(2)` writes
 *     ₦1005.00. That is the exact harm the guard was added to prevent, reachable by
 *     rewriting the amount into a form no UI produces.
 *
 *  2. THE DERIVED JOURNAL CAN REFUSE A LIVE PAYMENT. The poster creates
 *     `liability:wallet:N` with `allow_negative = true` and explains at length why an
 *     additive mirror must never be able to fail a money path. The backfill creates the
 *     same account with `false`, and `ledger_account_id` returns early for an existing
 *     code, so whichever runs first wins permanently. For any wallet the backfill
 *     accounted for, a later posted debit that drives the DERIVED balance below zero
 *     raises `check_violation` inside the customer's money transaction and the payment
 *     fails — an accounting mirror declining a transaction the authoritative ledger
 *     approved.
 *
 *  3. A SKIPPED POSTING IS PERMANENT, so movement leaves the journal silently. The poster
 *     is `AFTER INSERT` only. A row inserted without balance snapshots in a status other
 *     than 'completed' hits `RETURN 0`, and nothing re-posts when it later settles. The
 *     money moved; the journal does not know. Nothing counts these.
 *
 * Gaps 2 and 3 compose into the failure in `describe("gap 2")` below: an unposted credit
 * followed by a posted debit is precisely how a derived balance goes negative while the
 * authoritative one never does.
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

const { decimalPlacesOf } = await import("../money.js");
const { doubleEntryLedgerCommands, ledgerSeedCommands } = await import(
  "../migrate_double_entry_ledger.js"
);
const { postOpeningResidual, computeWalletResiduals, trialBalanceMinor } = await import(
  "../ledgerBackfill.js"
);

/** Production DDL for the two tables the journal hangs off, from information_schema. */
const BASE_DDL = `
  CREATE TABLE wallets (
    id       serial PRIMARY KEY,
    user_id  text NOT NULL,
    balance  numeric(10,2) NOT NULL DEFAULT 0.00,
    currency text NOT NULL DEFAULT 'NGN'
  );
  CREATE TABLE transactions (
    id serial PRIMARY KEY,
    from_wallet_id integer,
    to_wallet_id integer,
    amount numeric(10,2) NOT NULL,
    type text NOT NULL,
    status text NOT NULL DEFAULT 'completed',
    note text,
    created_at timestamp DEFAULT now(),
    gateway_transaction_reference text,
    available_balance_before numeric(12,2),
    available_balance_after numeric(12,2),
    direction text
  );
`;

const q = {
  async query(sql: string, params?: unknown[]) {
    const r = await client.query(sql, params as any[]);
    return { rows: r.rows as any[], rowCount: r.rows.length };
  },
};

async function applyLedger() {
  for (const cmd of doubleEntryLedgerCommands()) await client.exec(cmd);
  for (const cmd of ledgerSeedCommands()) await client.exec(cmd);
}

beforeAll(async () => {
  await client.exec(BASE_DDL);
  await applyLedger();
});

beforeEach(async () => {
  await client.exec(`
    DROP TRIGGER IF EXISTS transactions_post_to_ledger ON transactions;
    DROP TRIGGER IF EXISTS transactions_post_to_ledger_after_update ON transactions;
    DROP TRIGGER IF EXISTS ledger_entries_append_only ON ledger_entries;
    DROP TRIGGER IF EXISTS ledger_transactions_append_only ON ledger_transactions;
    TRUNCATE ledger_entries, ledger_transactions, ledger_account_balances RESTART IDENTITY;
    TRUNCATE ledger_skipped_transactions;
    DELETE FROM ledger_accounts;
    DELETE FROM transactions;
    DELETE FROM wallets;
  `);
  await applyLedger();
});

async function seedWallet(balance: string): Promise<number> {
  const r = await client.query<{ id: number }>(
    `INSERT INTO wallets (user_id, balance) VALUES ('u1', $1::numeric) RETURNING id`,
    [balance],
  );
  return r.rows[0]!.id;
}

async function moneyRow(opts: {
  type: string;
  amount: string;
  from?: number | null;
  to?: number | null;
  before?: string | null;
  after?: string | null;
  status?: string;
}): Promise<number> {
  const r = await client.query<{ id: number }>(
    `INSERT INTO transactions
       (from_wallet_id, to_wallet_id, amount, type, status, available_balance_before, available_balance_after)
     VALUES ($1,$2,$3::numeric,$4,$5,$6::numeric,$7::numeric) RETURNING id`,
    [
      opts.from ?? null,
      opts.to ?? null,
      opts.amount,
      opts.type,
      opts.status ?? "completed",
      opts.before ?? null,
      opts.after ?? null,
    ],
  );
  return r.rows[0]!.id;
}

async function accountAllowsNegative(code: string): Promise<boolean | null> {
  const r = await client.query<{ allow_negative: boolean }>(
    `SELECT allow_negative FROM ledger_accounts WHERE code = $1`,
    [code],
  );
  return r.rows[0]?.allow_negative ?? null;
}

async function entryCount(ref: string): Promise<number> {
  const r = await client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM ledger_entries e
       JOIN ledger_transactions t ON t.id = e.transaction_id
      WHERE t.ref = $1`,
    [ref],
  );
  return Number(r.rows[0]?.n ?? 0);
}

// ═════════════════════════════════════════════════════════════════════════════════════
// GAP 1 — the precision gate, and being charged more than you asked to send
// ═════════════════════════════════════════════════════════════════════════════════════

describe("gap 1: exponent notation must not bypass the two-decimal gate", () => {
  /*
   * The route gate is `if (decimalPlacesOf(amount) > 2) return 400`, applied to the RAW
   * body value, and then the amount is written as `parsed.toFixed(2)`. So any input where
   * decimalPlacesOf under-reports is an input that gets silently rounded — and rounding
   * UP means debiting more than the customer submitted.
   */
  it("counts the decimal places an exponent-form amount actually has", () => {
    expect(decimalPlacesOf("1004.999e0")).toBe(3);
    expect(decimalPlacesOf("100.999E0")).toBe(3);
    expect(decimalPlacesOf("1.00499e3")).toBe(2); // 1004.99 — genuinely 2dp, allowed
    expect(decimalPlacesOf("1e-7")).toBe(7); // sub-kobo, must be refused
    expect(decimalPlacesOf(1e-7)).toBe(7);
  });

  it("still reports 0 for exponent forms that are whole numbers", () => {
    expect(decimalPlacesOf("1E5")).toBe(0);
    expect(decimalPlacesOf("1e3")).toBe(0);
    expect(decimalPlacesOf("1.2e3")).toBe(0); // 1200
    expect(decimalPlacesOf("1.2000e3")).toBe(0);
  });

  it("refuses the amount that would be rounded UP against the customer", () => {
    /*
     * The concrete harm: ₦1004.999 submitted, ₦1005.00 debited. One tenth of a kobo per
     * request, and nothing anywhere records that a different figure was asked for.
     */
    const submitted = "1004.999e0";
    expect(Number.parseFloat(submitted).toFixed(2)).toBe("1005.00");
    expect(decimalPlacesOf(submitted)).toBeGreaterThan(2); // therefore refused at the gate
  });

  it("does not throw or mis-handle non-numeric or empty input", () => {
    expect(decimalPlacesOf("abc")).toBe(0);
    expect(decimalPlacesOf({})).toBe(0);
    expect(decimalPlacesOf(null)).toBe(0);
    expect(decimalPlacesOf(undefined)).toBe(0);
    expect(decimalPlacesOf("")).toBe(0);
  });

  it("keeps every decimal case the existing suite pins", () => {
    // Regression guard: the plain-decimal path must be untouched by the exponent fix.
    expect(decimalPlacesOf(10)).toBe(0);
    expect(decimalPlacesOf("10.5")).toBe(1);
    expect(decimalPlacesOf("10.99")).toBe(2);
    expect(decimalPlacesOf("10.50")).toBe(1);
    expect(decimalPlacesOf("10.00")).toBe(0);
    expect(decimalPlacesOf("10.999")).toBe(3);
    expect(decimalPlacesOf(1.005)).toBe(3);
    expect(decimalPlacesOf(0.07)).toBe(2);
    expect(decimalPlacesOf("1.23456789")).toBe(8);
  });
});

// ═════════════════════════════════════════════════════════════════════════════════════
// GAP 2 — the mirror must never be able to refuse a payment
// ═════════════════════════════════════════════════════════════════════════════════════

describe("gap 2: a backfilled wallet account must not be able to fail a money path", () => {
  it("creates the customer account with allow_negative = true, like the poster does", async () => {
    const w = await seedWallet("5000.00");
    // The backfill path: a wallet with a stored balance and no postable history at all.
    const residuals = await computeWalletResiduals(q);
    expect(residuals).toHaveLength(1);
    await postOpeningResidual(q, residuals[0]!);

    /*
     * This is the whole defect in one assertion. The poster passes `true` here; if the
     * backfill created the account first with `false`, `ledger_account_id` returns the
     * existing row on every later call and the flag never changes.
     */
    expect(await accountAllowsNegative(`liability:wallet:${w}`)).toBe(true);
  });

  it("does not refuse a debit that drives the DERIVED balance negative", async () => {
    const w = await seedWallet("5000.00");
    const residuals = await computeWalletResiduals(q);
    await postOpeningResidual(q, residuals[0]!);

    /*
     * An unposted credit — gap 3's silent skip — takes the authoritative balance to
     * ₦15,000 while the journal still derives ₦5,000.
     */
    await moneyRow({ type: "funding", amount: "10000.00", to: w, status: "pending" });
    await client.query(`UPDATE wallets SET balance = 15000.00 WHERE id = $1`, [w]);

    /*
     * Now a legitimate ₦12,000 spend. wallets.balance permits it (₦15,000 available), so
     * the authoritative ledger approves. The journal derives 5,000 - 12,000 = -7,000.
     *
     * The mirror must RECORD that, not raise. If this rejects, a real customer payment
     * fails because of a gap in the journal's own history.
     */
    await expect(
      moneyRow({
        type: "airtime",
        amount: "12000.00",
        from: w,
        before: "15000.00",
        after: "3000.00",
      }),
    ).resolves.toBeGreaterThan(0);

    // And the book still balances — the negative position is a reconciliation finding.
    expect(await trialBalanceMinor(q)).toBe(0);
  });
});

// ═════════════════════════════════════════════════════════════════════════════════════
// GAP 3 — a skipped posting is silent and permanent
// ═════════════════════════════════════════════════════════════════════════════════════

describe("gap 3: movement must not disappear from the journal when a row settles later", () => {
  it("posts a row that is inserted pending without snapshots and later completes", async () => {
    const w = await seedWallet("0.00");
    /*
     * Inserted with no snapshots and status 'pending' — the poster's `RETURN 0` at the
     * "no snapshots and not completed" exit. Because the trigger is AFTER INSERT only,
     * nothing revisits this row when it settles.
     */
    const id = await moneyRow({ type: "funding", amount: "2500.00", to: w, status: "pending" });
    expect(await entryCount(`tx:${id}`)).toBe(0); // correctly not posted yet: no money moved

    // It settles. The money has now moved, and the journal must learn about it.
    await client.query(
      `UPDATE transactions SET status = 'completed', available_balance_before = 0.00,
              available_balance_after = 2500.00 WHERE id = $1`,
      [id],
    );
    await client.query(`UPDATE wallets SET balance = 2500.00 WHERE id = $1`, [w]);

    expect(await entryCount(`tx:${id}`)).toBe(2);
    expect(await trialBalanceMinor(q)).toBe(0);
  });

  it("records a skip so an unpostable row is queryable rather than merely absent", async () => {
    const w = await seedWallet("100.00");
    /*
     * A row that genuinely cannot be posted: no snapshots, no wallet attribution at all.
     * Dropping it may be correct, but it must leave a trace — "the journal is short by an
     * amount nobody can name" is the condition this whole PR exists to end.
     */
    const id = await moneyRow({ type: "airtime", amount: "50.00", from: null, to: null });
    expect(await entryCount(`tx:${id}`)).toBe(0);

    const skipped = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ledger_skipped_transactions WHERE transaction_id = $1`,
      [id],
    );
    expect(Number(skipped.rows[0]?.n ?? 0)).toBe(1);
    void w;
  });

  it("fails reconciliation while a row is unpostable, and passes once it is placed", async () => {
    /*
     * Storing the skip is only half of it. An incomplete journal must not be able to report
     * LEDGER OK, because "balanced" was the word being read as "reconciled".
     */
    const { verifyLedger, describeVerification } = await import("../ledgerVerify.js");
    // Stored balance is ₦50 and the row that put it there has no wallet attribution, so the
    // journal cannot account for the ₦50 the customer is holding.
    const w = await seedWallet("50.00");
    const id = await moneyRow({ type: "funding", amount: "50.00", from: null, to: null });

    let v = await verifyLedger(q);
    expect(v.skippedTransactions).toEqual([
      { reason: "no_wallet_attribution", count: 1, totalMinor: 5000 },
    ]);
    expect(v.balanced).toBe(false);
    expect(describeVerification(v)).toMatch(/LEDGER DISCREPANCY/);
    expect(describeVerification(v)).toMatch(/skipped\[no_wallet_attribution\]=1/);

    // Attribute it, which is what an operator correcting the row would do.
    await client.query(
      `UPDATE transactions SET to_wallet_id = $1, available_balance_before = 0.00,
              available_balance_after = 50.00 WHERE id = $2`,
      [w, id],
    );

    v = await verifyLedger(q);
    expect(v.skippedTransactions).toEqual([]);
    expect(v.trialBalanceMinor).toBe(0);
    expect(describeVerification(v)).toMatch(/^LEDGER OK/);
  });

  it("does not count a pending row against reconciliation", async () => {
    // 'awaiting_settlement' is expected and self-clearing: no money has moved yet, so its
    // absence from the journal is correct rather than a discrepancy.
    const { verifyLedger } = await import("../ledgerVerify.js");
    const w = await seedWallet("0.00");
    await moneyRow({ type: "funding", amount: "1000.00", to: w, status: "pending" });

    const v = await verifyLedger(q);
    expect(v.skippedTransactions).toEqual([
      { reason: "awaiting_settlement", count: 1, totalMinor: 100000 },
    ]);
    expect(v.balanced).toBe(true);
  });
});

/**
 * TRANSFER SETTLEMENT IN THE JOURNAL — does the money end up where it went?
 * ═════════════════════════════════════════════════════════════════════════════════════
 *
 * The trigger encumbers `asset:payouts_in_flight` with the full gross when a payout is dispatched,
 * because the customer's `transactions` row carries amount+fee as one figure. Nothing relieved it:
 * a SUCCESS wrote no `transactions` row at all, so the account grew by every transfer ever sent and
 * never came down. It did not mean "money in flight", it meant "money ever sent", and the fee
 * component of every transfer was sitting in it permanently while `income:fees` had never received
 * a naira of transfer revenue.
 *
 * `postTransferSettlement` closes both with two balanced pairs at the moment the provider confirms.
 * What this suite pins is the property that makes it correct rather than merely present:
 *
 *     for a settled transfer, asset:payouts_in_flight returns to EXACTLY zero,
 *     and for a reversed one it returns to EXACTLY zero as well, by a different route.
 *
 * The two routes are the whole design. On success the relief is split payout/fee, because the fee
 * is earned. On failure the `reversal` row's own posting relieves the entire gross and no fee is
 * ever recognised — which is why the failure path needs no fee handling and no compensating entry.
 *
 * The amounts below use ₦900 + ₦50 fee on a ₦10,000 wallet throughout, so every figure in an
 * assertion can be checked by hand.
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

const { doubleEntryLedgerCommands, ledgerSeedCommands } = await import(
  "../migrate_double_entry_ledger.js"
);
const { postTransferSettlement, postPlatformPair } = await import("../ledgerPost.js");
const { verifyLedger, unbackedAssetPositions, describeVerification } = await import(
  "../ledgerVerify.js"
);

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

/**
 * A wallet the JOURNAL also knows about, funded through a real row.
 *
 * `seedWallet` writes `wallets.balance` directly, which is fine for the cases that only inspect
 * platform accounts — but it leaves the journal with no history for that wallet, so any case that
 * calls `verifyLedger` would see a wallet disagreement that is an artefact of the fixture rather
 * than of the code under test. Anything asserting on `balanced` has to start from a funded wallet.
 */
async function openWallet(balance: number): Promise<number> {
  const w = await seedWallet("0.00");
  await client.query(
    `INSERT INTO transactions
       (to_wallet_id, amount, type, status, available_balance_before, available_balance_after, direction)
     VALUES ($1, $2::numeric, 'funding', 'completed', 0.00, $2::numeric, 'CREDIT')`,
    [w, balance.toFixed(2)],
  );
  await client.query(`UPDATE wallets SET balance = $1::numeric WHERE id = $2`, [
    balance.toFixed(2),
    w,
  ]);
  return w;
}

async function balanceOf(code: string): Promise<number> {
  const r = await client.query<{ m: string }>(
    `SELECT COALESCE(b.balance_minor, 0)::bigint AS m
       FROM ledger_accounts a LEFT JOIN ledger_account_balances b ON b.account_id = a.id
      WHERE a.code = $1`,
    [code],
  );
  return Number(r.rows[0]?.m ?? 0);
}

async function trialBalance(): Promise<number> {
  const r = await client.query<{ d: string }>(`
    SELECT COALESCE(SUM(CASE WHEN direction = 'DEBIT' THEN amount_minor ELSE -amount_minor END), 0)::bigint AS d
      FROM ledger_entries`);
  return Number(r.rows[0]?.d ?? 0);
}

/** Dispatch a payout the way the transfer route does: ONE row for amount + fee, pending. */
async function dispatchPayout(opts: {
  wallet: number;
  transferId: number;
  amount: number;
  fee: number;
  openingBalance: number;
}): Promise<number> {
  const total = opts.amount + opts.fee;
  const after = opts.openingBalance - total;
  const r = await client.query<{ id: number }>(
    `INSERT INTO transactions
       (from_wallet_id, amount, type, status, gateway_transaction_reference,
        available_balance_before, available_balance_after, direction)
     VALUES ($1, $2::numeric, 'bank_transfer', 'pending', $3, $4::numeric, $5::numeric, 'DEBIT')
     RETURNING id`,
    [
      opts.wallet,
      total.toFixed(2),
      `PP-XFER-${opts.transferId}`,
      opts.openingBalance.toFixed(2),
      after.toFixed(2),
    ],
  );
  await client.query(`UPDATE wallets SET balance = $1::numeric WHERE id = $2`, [
    after.toFixed(2),
    opts.wallet,
  ]);
  return r.rows[0]!.id;
}

const IN_FLIGHT = "asset:payouts_in_flight";

describe("a dispatched payout encumbers the gross", () => {
  it("credits payouts_in_flight with amount AND fee, because the row carries one figure", async () => {
    const w = await seedWallet("10000.00");
    await dispatchPayout({ wallet: w, transferId: 1, amount: 900, fee: 50, openingBalance: 10000 });

    // Asset credited → the balance goes negative, which is the pre-existing modelling choice.
    expect(await balanceOf(IN_FLIGHT)).toBe(-95000);
    expect(await balanceOf("income:fees")).toBe(0);
    expect(await trialBalance()).toBe(0);
  });
});

describe("a confirmed payout relieves in-flight to exactly zero", () => {
  it("splits the relief into payout and fee", async () => {
    const w = await seedWallet("10000.00");
    await dispatchPayout({ wallet: w, transferId: 7, amount: 900, fee: 50, openingBalance: 10000 });

    await postTransferSettlement({ transferId: 7, amount: "900.00", fee: "50.00" });

    // The whole point: the account means "in flight", so a settled transfer leaves nothing in it.
    expect(await balanceOf(IN_FLIGHT)).toBe(0);
    // The fee became revenue at the moment the transfer was known to have succeeded.
    expect(await balanceOf("income:fees")).toBe(5000);
    // And the payout left our float. Negative because inbound settlement is not journalled yet.
    expect(await balanceOf("cash:psb:float")).toBe(-90000);
    expect(await trialBalance()).toBe(0);
  });

  it("relieves the full gross when the transfer carried no fee", async () => {
    const w = await seedWallet("10000.00");
    await dispatchPayout({ wallet: w, transferId: 8, amount: 900, fee: 0, openingBalance: 10000 });

    await postTransferSettlement({ transferId: 8, amount: "900.00", fee: "0.00" });

    expect(await balanceOf(IN_FLIGHT)).toBe(0);
    expect(await balanceOf("income:fees")).toBe(0); // no fee to recognise
    expect(await balanceOf("cash:psb:float")).toBe(-90000);
    expect(await trialBalance()).toBe(0);
  });

  it("posts once however many times settlement is replayed", async () => {
    /*
     * The redelivery path in `updateBankTransferStatus` calls the settle helper for a row that is
     * ALREADY settled, on purpose — a redelivery is exactly when the first attempt may have been
     * interrupted. And every app instance runs the reconciler, with no leader election anywhere in
     * this repository, so several can confirm the same transfer at once.
     */
    const w = await seedWallet("10000.00");
    await dispatchPayout({ wallet: w, transferId: 9, amount: 900, fee: 50, openingBalance: 10000 });

    await Promise.all([
      postTransferSettlement({ transferId: 9, amount: "900.00", fee: "50.00" }),
      postTransferSettlement({ transferId: 9, amount: "900.00", fee: "50.00" }),
      postTransferSettlement({ transferId: 9, amount: "900.00", fee: "50.00" }),
    ]);
    await postTransferSettlement({ transferId: 9, amount: "900.00", fee: "50.00" });

    expect(await balanceOf(IN_FLIGHT)).toBe(0);
    expect(await balanceOf("income:fees")).toBe(5000); // not 4 × 5000
    expect(await balanceOf("cash:psb:float")).toBe(-90000);
    expect(await trialBalance()).toBe(0);

    const refs = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ledger_transactions WHERE ref LIKE 'settle:transfer:9%'`,
    );
    expect(Number(refs.rows[0]!.n)).toBe(2); // the payout leg and the fee leg, once each
  });

  it("keeps each transfer's settlement independent", async () => {
    const w = await seedWallet("10000.00");
    await dispatchPayout({ wallet: w, transferId: 11, amount: 900, fee: 50, openingBalance: 10000 });
    await dispatchPayout({ wallet: w, transferId: 12, amount: 100, fee: 10, openingBalance: 9050 });

    await postTransferSettlement({ transferId: 11, amount: "900.00", fee: "50.00" });
    // 12 is still in flight, so its gross must remain encumbered.
    expect(await balanceOf(IN_FLIGHT)).toBe(-11000);

    await postTransferSettlement({ transferId: 12, amount: "100.00", fee: "10.00" });
    expect(await balanceOf(IN_FLIGHT)).toBe(0);
    expect(await balanceOf("income:fees")).toBe(6000); // 50 + 10
    expect(await trialBalance()).toBe(0);
  });
});

describe("a failed payout conserves money exactly, and earns no fee", () => {
  it("returns to zero in-flight with nothing in income", async () => {
    const w = await openWallet(10000);
    await dispatchPayout({ wallet: w, transferId: 20, amount: 900, fee: 50, openingBalance: 10000 });
    expect(await balanceOf(IN_FLIGHT)).toBe(-95000);

    /*
     * The reversal is a NEW row for amount + fee, which is how every refund path in this codebase
     * returns money. Its own posting relieves the entire gross, so the failure path needs no fee
     * handling — and because the fee is only recognised on confirmed success, there is no revenue
     * to un-recognise.
     */
    await client.query(
      `INSERT INTO transactions
         (to_wallet_id, amount, type, status, available_balance_before, available_balance_after, direction)
       VALUES ($1, 950.00, 'reversal', 'completed', 9050.00, 10000.00, 'CREDIT')`,
      [w],
    );
    await client.query(`UPDATE wallets SET balance = 10000.00 WHERE id = $1`, [w]);

    expect(await balanceOf(IN_FLIGHT)).toBe(0);
    expect(await balanceOf("income:fees")).toBe(0);
    // The float still holds exactly what `openWallet` funded in: the payout failed, so no money
    // left it. This asserted 0 while funding posted to the in-transit account instead.
    expect(await balanceOf("cash:psb:float")).toBe(1000000);
    expect(await trialBalance()).toBe(0);

    // The customer is whole and the journal agrees with the wallet.
    const v = await verifyLedger(q);
    expect(v.walletDisagreements).toEqual([]);
    expect(v.balanced).toBe(true);
  });

  it("does not let a reversal AND a settlement both be counted", async () => {
    /*
     * A transfer cannot be both reversed and settled, but a reconciler bug or a provider changing
     * its answer could try. Whichever happens, in-flight must not be left with a phantom balance
     * that no future event will clear.
     */
    const w = await seedWallet("10000.00");
    await dispatchPayout({ wallet: w, transferId: 21, amount: 900, fee: 50, openingBalance: 10000 });
    await client.query(
      `INSERT INTO transactions
         (to_wallet_id, amount, type, status, available_balance_before, available_balance_after, direction)
       VALUES ($1, 950.00, 'reversal', 'completed', 9050.00, 10000.00, 'CREDIT')`,
      [w],
    );
    expect(await balanceOf(IN_FLIGHT)).toBe(0);

    await postTransferSettlement({ transferId: 21, amount: "900.00", fee: "50.00" });

    /*
     * In-flight is now +95000: the settlement relieved an encumbrance the reversal had already
     * cleared. That is a real double-count, and the assertion here is not that it is impossible —
     * it is that the journal SHOWS it rather than hiding it. A positive in-flight asset with no
     * matching dispatch is exactly what reconciliation is for, and the trial balance stays intact
     * so the finding is diagnosable.
     */
    expect(await balanceOf(IN_FLIGHT)).toBe(95000);
    expect(await trialBalance()).toBe(0);
  });
});

describe("an inbound funding fee reaches the journal, so the cash leg is gross", () => {
  /*
   * The `transactions` row for a deposit carries the NET credit, which is right — it is what the
   * customer received. The consequence was that the journal never saw the fee at all: `income:fees`
   * got nothing from inbound, and `cash:in_transit:psb` was understated by every fee ever charged,
   * even though `platform_revenue` recorded each one.
   */
  async function creditNet(wallet: number, net: number, before: number) {
    await client.query(
      `INSERT INTO transactions
         (to_wallet_id, amount, type, status, available_balance_before, available_balance_after, direction)
       VALUES ($1, $2::numeric, 'funding', 'completed', $3::numeric, $4::numeric, 'CREDIT')`,
      [wallet, net.toFixed(2), before.toFixed(2), (before + net).toFixed(2)],
    );
    await client.query(`UPDATE wallets SET balance = $1::numeric WHERE id = $2`, [
      (before + net).toFixed(2),
      wallet,
    ]);
  }

  it("posts the fee so gross = net + fee across the two entries", async () => {
    const w = await seedWallet("0.00");
    // ₦1,000 arrived, ₦25 fee, ₦975 credited.
    await creditNet(w, 975, 0);
    expect(await balanceOf("cash:psb:float")).toBe(97500);
    expect(await balanceOf("income:fees")).toBe(0);

    await postPlatformPair({
      ref: "inbound:fee:REF-1",
      kind: "inbound_fee",
      debitCode: "cash:psb:float",
      creditCode: "income:fees",
      amountMinor: 2500,
      sourceTable: "platform_revenue",
      sourceId: "REF-1",
    });

    // The float now holds the GROSS that actually arrived at the provider.
    expect(await balanceOf("cash:psb:float")).toBe(100000);
    expect(await balanceOf("income:fees")).toBe(2500);
    // And the customer is owed only the net.
    expect(await balanceOf(`liability:wallet:${w}`)).toBe(97500);
    expect(await trialBalance()).toBe(0);
  });

  it("cannot book the same inbound fee twice on a webhook redelivery", async () => {
    const w = await seedWallet("0.00");
    await creditNet(w, 975, 0);
    const fee = {
      ref: "inbound:fee:REF-2",
      kind: "inbound_fee",
      debitCode: "cash:psb:float",
      creditCode: "income:fees",
      amountMinor: 2500,
      sourceTable: "platform_revenue",
      sourceId: "REF-2",
    };
    await Promise.all([postPlatformPair(fee), postPlatformPair(fee), postPlatformPair(fee)]);
    await postPlatformPair(fee);

    expect(await balanceOf("income:fees")).toBe(2500);
    expect(await balanceOf("cash:psb:float")).toBe(100000);
    expect(await trialBalance()).toBe(0);
  });
});

describe("the unbacked-cash gap is measured rather than hidden", () => {
  it("reports a negative platform asset without calling the journal unbalanced", async () => {
    /*
     * A payout settling out of a float that was never funded — which is exactly the historical
     * position: money paid out against deposits recorded before inbound settlement was journalled
     * to the float. `seedWallet` rather than `openWallet` on purpose, so the wallet's balance exists
     * without a journalled inbound behind it, and the float goes below zero.
     *
     * A negative asset is arithmetically impossible in reality, so it always means a funding side
     * that is not recorded. It must be measured, and it must NOT be silently absorbed.
     */
    const w = await seedWallet("10000.00");
    await dispatchPayout({ wallet: w, transferId: 30, amount: 900, fee: 50, openingBalance: 10000 });
    await postTransferSettlement({ transferId: 30, amount: "900.00", fee: "50.00" });

    const unbacked = await unbackedAssetPositions(q);
    expect(unbacked).toEqual([{ code: "cash:psb:float", balanceMinor: -90000 }]);

    const v = await verifyLedger(q);
    expect(v.unbackedAssetPositions).toEqual([{ code: "cash:psb:float", balanceMinor: -90000 }]);
    /*
     * `balanced` is about whether the JOURNAL broke, and it did not — the trial balance is intact
     * and every posting is a balanced pair. What is not established is that customer money is backed
     * by real cash, which is a different claim reported separately by `psbFloat`. Making `balanced`
     * false for a known, externally-blocked gap would produce a flag that is permanently false, and
     * a flag nobody reads catches no regressions.
     *
     * Note this wallet DOES disagree with the journal, because its balance was seeded without a
     * journalled inbound — so `balanced` is false here for that reason, which is the correct
     * reading: an unjournalled balance is a real discrepancy.
     */
    expect(v.walletDisagreements).toHaveLength(1);
    expect(v.balanced).toBe(false);
    // But the unbacked position must be visible in the verdict line either way.
    expect(describeVerification(v)).toMatch(/unbacked\[cash:psb:float\]/);
  });

  it("shows the float fully backing customer liabilities once inbound is journalled", async () => {
    /*
     * The contrast to the case above, and the state the model is meant to produce: money in through
     * the float, money out of the float, and what remains covers what is owed.
     */
    const w = await openWallet(10000);
    await dispatchPayout({ wallet: w, transferId: 31, amount: 900, fee: 50, openingBalance: 10000 });
    await postTransferSettlement({ transferId: 31, amount: "900.00", fee: "50.00" });

    const v = await verifyLedger(q);
    expect(v.unbackedAssetPositions).toEqual([]); // nothing impossible anywhere
    expect(v.walletDisagreements).toEqual([]);
    expect(v.balanced).toBe(true);
    // ₦10,000 in, ₦900 out → ₦9,100 held; ₦9,050 owed; the ₦50 difference is the fee we earned.
    expect(v.psbFloat.recordedCashMinor).toBe(910000);
    expect(v.psbFloat.customerLiabilitiesMinor).toBe(905000);
    expect(v.psbFloat.backingShortfallMinor).toBe(-5000);
  });
});

describe("the platform posting primitive refuses nonsense", () => {
  it("posts nothing for a non-positive or non-finite amount", async () => {
    for (const amountMinor of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        await postPlatformPair({
          ref: `junk:${String(amountMinor)}`,
          kind: "test",
          debitCode: IN_FLIGHT,
          creditCode: "income:fees",
          amountMinor,
          sourceTable: "test",
          sourceId: "0",
        }),
      ).toBe(false);
    }
    expect(await trialBalance()).toBe(0);
    const n = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ledger_entries`);
    expect(Number(n.rows[0]!.n)).toBe(0);
  });

  it("never throws when the journal is not there to post into", async () => {
    // A bookkeeping failure must not be able to fail an operation on real money.
    await client.exec(`DROP FUNCTION IF EXISTS ledger_post_pair CASCADE`);
    await expect(
      postTransferSettlement({ transferId: 99, amount: "900.00", fee: "50.00" }),
    ).resolves.toBeUndefined();
    await applyLedger();
  });

  it("does not journal a settlement whose amount is unusable", async () => {
    await expect(
      postTransferSettlement({ transferId: 98, amount: "not-a-number", fee: "0.00" }),
    ).resolves.toBeUndefined();
    expect(await trialBalance()).toBe(0);
  });
});

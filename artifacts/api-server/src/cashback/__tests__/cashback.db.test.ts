/**
 * The cashback engine against a real Postgres (PGlite), through the real wallet functions.
 *
 * The guarantees under test are the ones that matter for money: the customer pays the full
 * price, a confirmed ₦100 purchase at 10% earns exactly ₦10 exactly once, nothing is earned
 * before confirmation or after a refund, cashback can only be spent atomically and only on the
 * purchase it pays for, and spending cashback never earns more cashback.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const schema = await import("@workspace/db");
const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../../db", () => ({
  get db() {
    return testDb;
  },
  pool: { query: (q: string, p?: unknown[]) => client.query(q, p as any) },
}));
// Daily-limit checks are covered elsewhere; here they only need to allow the purchase.
vi.mock("../../limits", async (orig) => ({ ...(await orig<any>()), assertSpendWithinLimits: async () => {} }));
// The recovery-debt pre-check deliberately runs on a separate connection (see debitWallet); PGlite
// has one connection, so inside a purchase transaction it would wait on itself. Covered elsewhere.
vi.mock("../../cards/obligations", async (orig) => ({
  ...(await orig<any>()),
  assertNotUnderRecoveryRestriction: async () => {},
}));
// The general-ledger pair is idempotent on its ref and covered by the ledger suites.
const posted: string[] = [];
vi.mock("../../ledgerPost", () => ({
  postPlatformPair: async (p: { ref: string }) => {
    posted.push(p.ref);
    return true;
  },
}));

const { storage } = await import("../../storage");
const engine = await import("../engine");
const { CASHBACK_SQL } = await import("../../migrate_cashback");
const { discountRuleProblems } = await import("../../billerDiscounts");
const { validateControlValue } = await import("../../controls");

const USER = "user-cb";
let walletId = 0;

async function q<T = any>(text: string, params: unknown[] = []): Promise<T[]> {
  return (await client.query<T>(text, params as any)).rows;
}
const walletBalance = async () => Number((await q<{ balance: string }>(`SELECT balance FROM wallets WHERE id = $1`, [walletId]))[0]!.balance);
const cashback = async () => engine.cashbackBalance(USER);

async function setRules(airtime: Record<string, number>, extra: Record<string, string> = {}) {
  await q(`DELETE FROM bank_controls`);
  await q(`INSERT INTO bank_controls (key, value) VALUES ('biller_instant_discounts', $1)`, [JSON.stringify({ airtime })]);
  // No fallback unless a test sets one, so only the network rule decides.
  await q(`INSERT INTO bank_controls (key, value) VALUES ('airtime_commission_percent', $1)`, [extra.airtime_commission_percent ?? "0"]);
  await q(`INSERT INTO bank_controls (key, value) VALUES ('data_commission_percent', '0')`);
  await q(`INSERT INTO bank_controls (key, value) VALUES ('cashback_max_per_txn_ngn', $1)`, [extra.cashback_max_per_txn_ngn ?? "5000"]);
  await q(`INSERT INTO bank_controls (key, value) VALUES ('cashback_budget_ngn', $1)`, [extra.cashback_budget_ngn ?? "0"]);
}

const buy = (price: number, opts: { useCashback?: boolean; network?: string } = {}) =>
  engine.chargeBillPurchase(storage, {
    userId: USER,
    walletId,
    kind: "airtime",
    price,
    network: opts.network ?? "MTN",
    note: `Airtime ₦${price}`,
    useCashback: opts.useCashback,
  });
const confirm = (txId: number) => q(`UPDATE transactions SET status = 'completed' WHERE id = $1`, [txId]);
const markProcessing = (txId: number) => q(`UPDATE transactions SET status = 'processing' WHERE id = $1`, [txId]);
const refund = (txId: number, amount: number) =>
  storage.creditWallet(walletId, amount, "Refund", "bill_refund", { gatewayReference: `REFUND-${txId}` });

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (id varchar PRIMARY KEY, is_test_actor boolean NOT NULL DEFAULT false);
    CREATE TABLE wallets (
      id serial PRIMARY KEY, user_id text NOT NULL, balance numeric(10,2) NOT NULL DEFAULT 0,
      currency text NOT NULL DEFAULT 'NGN',
      CONSTRAINT wallets_balance_is_a_sane_amount CHECK (balance <> 'NaN'::numeric AND balance >= 0)
    );
    CREATE TABLE transactions (
      id serial PRIMARY KEY,
      wallet_transaction_reference uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
      gateway_transaction_reference text, from_wallet_id integer, to_wallet_id integer,
      amount numeric(10,2) NOT NULL, available_balance_before numeric(12,2), available_balance_after numeric(12,2),
      type text NOT NULL, direction text, status text NOT NULL DEFAULT 'completed', note text,
      created_at timestamp DEFAULT now(), assigned_admin_id text, transfer_note text, bill_provider text,
      reconciliation_status text, last_requery_at timestamp, requery_attempts integer NOT NULL DEFAULT 0,
      provider_status text, reconciliation_note text, meter_token text, meter_token_at timestamp
    );
    CREATE UNIQUE INDEX uniq_bill_refund_ref ON transactions (gateway_transaction_reference)
      WHERE gateway_transaction_reference LIKE 'REFUND-%';
    CREATE TABLE card_obligations (
      id serial PRIMARY KEY, user_id varchar NOT NULL, source text NOT NULL, source_ref text NOT NULL,
      outstanding_ngn numeric(14,2) NOT NULL DEFAULT 0, status text NOT NULL DEFAULT 'OUTSTANDING'
    );
    CREATE TABLE bank_controls (
      id serial PRIMARY KEY, key text NOT NULL UNIQUE, value text NOT NULL, description text,
      updated_at timestamp DEFAULT now(), updated_by text
    );
  `);
  for (const stmt of CASHBACK_SQL) await client.exec(stmt);
});

beforeEach(async () => {
  posted.length = 0;
  // cashback_entries is append-only by trigger, so a test resets it the way an operator cannot.
  await client.exec(`
    ALTER TABLE cashback_entries DISABLE TRIGGER cashback_entries_no_change;
    ALTER TABLE cashback_quotes DISABLE TRIGGER cashback_quotes_no_change;
    DELETE FROM cashback_entries; DELETE FROM cashback_quotes; DELETE FROM cashback_accounts;
    ALTER TABLE cashback_entries ENABLE TRIGGER cashback_entries_no_change;
    ALTER TABLE cashback_quotes ENABLE TRIGGER cashback_quotes_no_change;
    DELETE FROM transactions; DELETE FROM wallets; DELETE FROM users;
  `);
  await q(`INSERT INTO users (id) VALUES ($1)`, [USER]);
  walletId = (await q<{ id: number }>(`INSERT INTO wallets (user_id, balance) VALUES ($1, '1000.00') RETURNING id`, [USER]))[0]!.id;
  await setRules({ MTN: 10 });
});

describe("the calculation", () => {
  const base = { kind: "airtime" as const, network: "MTN", airtimeFallbackPercent: 0, dataFallbackPercent: 0, maxPerTransactionNgn: 5000 };

  it("₦100 at 10% is exactly ₦10, never ₦30", () => {
    const quote = engine.computeCashback({ ...base, price: 100, rules: { airtime: { MTN: 10 } } });
    expect(quote.amount).toBe(10);
    expect(quote.amount).not.toBe(30);
    expect(quote.percent).toBe(10);
  });

  it("₦100 at 1% is exactly ₦1", () => {
    expect(engine.computeCashback({ ...base, price: 100, rules: { airtime: { MTN: 1 } } }).amount).toBe(1);
  });

  it("rounds down to the kobo", () => {
    // 2.5% of ₦333.33 = ₦8.33325 → ₦8.33
    expect(engine.computeCashback({ ...base, price: 333.33, rules: { airtime: { MTN: 2.5 } } }).amount).toBe(8.33);
  });

  it("caps a single reward at the per-transaction maximum", () => {
    expect(engine.computeCashback({ ...base, maxPerTransactionNgn: 5, price: 100, rules: { airtime: { MTN: 10 } } }).amount).toBe(5);
  });

  it("refuses an out-of-range rate rather than paying it", () => {
    const quote = engine.computeCashback({ ...base, airtimeFallbackPercent: 30, price: 100, rules: {} });
    expect(quote.amount).toBe(0);
    expect(quote.refused).toMatch(/outside/);
  });

  it("earns nothing on the part paid with cashback", () => {
    expect(engine.computeCashback({ ...base, price: 100, applied: 100, rules: { airtime: { MTN: 10 } } }).amount).toBe(0);
    expect(engine.computeCashback({ ...base, price: 100, applied: 40, rules: { airtime: { MTN: 10 } } }).amount).toBe(6);
  });
});

describe("configuration changes", () => {
  it("rejects invalid or out-of-range rates at save time", () => {
    expect(discountRuleProblems({ airtime: { MTN: 30 } })).not.toHaveLength(0);
    expect(discountRuleProblems({ airtime: { MTN: -1 } })).not.toHaveLength(0);
    expect(discountRuleProblems({ airtime: { MTN: "abc" } })).not.toHaveLength(0);
    expect(discountRuleProblems({ airtime: { MTN: 10 }, data: { "mtn:1gb": 25 } })).toHaveLength(0);
  });

  it("caps the fallback rate controls at the cashback ceiling", () => {
    expect(validateControlValue("airtime_commission_percent", "25").ok).toBe(false);
    expect(validateControlValue("data_commission_percent", "20").ok).toBe(true);
    expect(validateControlValue("cashback_max_per_txn_ngn", "60000").ok).toBe(false);
  });

  it("applies a new rate to new purchases only, never to one already made", async () => {
    const first = await buy(100);
    await setRules({ MTN: 1 });
    await confirm(first.transaction.id);
    expect(await engine.awardBillCashback(first.transaction.id)).toMatchObject({ awarded: true, amount: 10 });
    const second = await buy(100);
    await confirm(second.transaction.id);
    expect(await engine.awardBillCashback(second.transaction.id)).toMatchObject({ awarded: true, amount: 1 });
  });
});

describe("a ₦100 purchase at 10%", () => {
  it("charges exactly ₦100 and awards exactly ₦10 after confirmation", async () => {
    const { transaction, quote } = await buy(100);
    expect(Number(transaction.amount)).toBe(100);
    expect(await walletBalance()).toBe(900);
    expect(quote.amount).toBe(10);
    expect(await cashback()).toBe(0); // nothing until the provider confirms

    await confirm(transaction.id);
    expect(await engine.awardBillCashback(transaction.id)).toEqual({ awarded: true, amount: 10, balance: 10 });
    expect(await cashback()).toBe(10);
    expect(await walletBalance()).toBe(900); // cashback is not in the wallet
    expect(posted).toEqual([`cashback:earn:${transaction.id}`]);
  });

  it("at 1% charges exactly ₦100 and awards exactly ₦1", async () => {
    await setRules({ MTN: 1 });
    const { transaction } = await buy(100);
    expect(await walletBalance()).toBe(900);
    await confirm(transaction.id);
    expect(await engine.awardBillCashback(transaction.id)).toMatchObject({ awarded: true, amount: 1 });
  });

  it("never awards the same reward twice, however often or concurrently it is asked", async () => {
    const { transaction } = await buy(100);
    await confirm(transaction.id);
    const results = await Promise.all(Array.from({ length: 6 }, () => engine.awardBillCashback(transaction.id)));
    expect(results.filter((r) => r.awarded)).toHaveLength(1);
    expect(await engine.awardBillCashback(transaction.id)).toEqual({ awarded: false, reason: "already_awarded" });
    expect(await engine.sweepCashbackAwards()).toBe(0);
    expect(await cashback()).toBe(10);
    expect(await q(`SELECT 1 FROM cashback_entries WHERE kind = 'EARN'`)).toHaveLength(1);
  });

  it("awards nothing while pending, and nothing for a failed purchase", async () => {
    const { transaction } = await buy(100);
    await markProcessing(transaction.id);
    expect(await engine.awardBillCashback(transaction.id)).toEqual({ awarded: false, reason: "not_completed" });
    await refund(transaction.id, 100);
    await confirm(transaction.id); // even if a stale pass later marks it completed
    expect(await engine.awardBillCashback(transaction.id)).toEqual({ awarded: false, reason: "refunded" });
    expect(await cashback()).toBe(0);
    expect(await walletBalance()).toBe(1000);
  });

  it("takes the cashback back when a confirmed purchase is later refunded", async () => {
    const { transaction } = await buy(100);
    await confirm(transaction.id);
    await engine.awardBillCashback(transaction.id);
    await refund(transaction.id, 100);
    expect(await cashback()).toBe(0);
    expect(await walletBalance()).toBe(1000);
    expect(await q(`SELECT kind FROM cashback_entries ORDER BY id`)).toEqual([{ kind: "EARN" }, { kind: "REVERSAL" }]);
  });

  it("the sweep awards a confirmed purchase no completion path handed over", async () => {
    const { transaction } = await buy(100);
    await confirm(transaction.id);
    expect(await engine.sweepCashbackAwards()).toBe(1);
    expect(await cashback()).toBe(10);
  });

  it("stops at the campaign budget", async () => {
    await setRules({ MTN: 10 }, { cashback_budget_ngn: "15" });
    const a = await buy(100);
    const b = await buy(100);
    await confirm(a.transaction.id);
    await confirm(b.transaction.id);
    expect(await engine.awardBillCashback(a.transaction.id)).toMatchObject({ awarded: true });
    expect(await engine.awardBillCashback(b.transaction.id)).toEqual({ awarded: false, reason: "budget_exhausted" });
  });
});

describe("spending cashback", () => {
  async function earn(amount: number) {
    const { transaction } = await buy(amount);
    await confirm(transaction.id);
    await engine.awardBillCashback(transaction.id);
  }

  it("pays part of a purchase atomically and earns only on the wallet-funded part", async () => {
    await earn(100); // ₦10 cashback, wallet 900
    const { applied, quote, transaction } = await buy(100, { useCashback: true });
    expect(applied).toBe(10);
    expect(await cashback()).toBe(0);
    expect(await walletBalance()).toBe(810); // 900 − (100 − 10)
    expect(quote.amount).toBe(9); // 10% of the ₦90 paid from the wallet, not of ₦100
    await confirm(transaction.id);
    await engine.awardBillCashback(transaction.id);
    expect(await cashback()).toBe(9);
  });

  it("a purchase paid entirely with cashback earns nothing, so there is no loop", async () => {
    await earn(100); // ₦10
    const { applied, quote, transaction } = await buy(10, { useCashback: true });
    expect(applied).toBe(10);
    expect(quote.amount).toBe(0);
    await confirm(transaction.id);
    expect(await engine.awardBillCashback(transaction.id)).toEqual({ awarded: false, reason: "no_reward" });
    expect(await cashback()).toBe(0);
  });

  it("gives spent cashback back to the cashback balance, not the wallet, when the purchase is refunded", async () => {
    await earn(100); // cashback 10, wallet 900
    const { transaction } = await buy(100, { useCashback: true }); // wallet 810
    await refund(transaction.id, 100);
    expect(await cashback()).toBe(10);
    expect(await walletBalance()).toBe(900); // only the ₦90 from the wallet came back to it
    await refund(transaction.id, 100).catch(() => undefined); // a repeated refund changes nothing
    expect(await cashback()).toBe(10);
    expect(await walletBalance()).toBe(900);
  });

  it("an insufficient balance rolls back everything, including the cashback it would have spent", async () => {
    await earn(100); // cashback 10, wallet 900
    await q(`UPDATE wallets SET balance = 50 WHERE id = $1`, [walletId]);
    await expect(buy(100, { useCashback: true })).rejects.toThrow(/Insufficient/);
    expect(await cashback()).toBe(10);
    expect(await walletBalance()).toBe(50);
    expect(await q(`SELECT 1 FROM cashback_quotes`)).toHaveLength(1); // only the first purchase
  });

  it("concurrent purchases cannot spend the same cashback twice", async () => {
    await earn(100); // ₦10
    const both = await Promise.all([buy(10, { useCashback: true }), buy(10, { useCashback: true })]);
    expect(both.map((b) => b.applied).sort()).toEqual([0, 10]);
    expect(await cashback()).toBe(0);
  });
});

describe("the record", () => {
  it("cannot be edited or deleted", async () => {
    const { transaction } = await buy(100);
    await confirm(transaction.id);
    await engine.awardBillCashback(transaction.id);
    await expect(q(`UPDATE cashback_entries SET amount = 30`)).rejects.toThrow(/append-only/);
    await expect(q(`DELETE FROM cashback_entries`)).rejects.toThrow(/append-only/);
    await expect(q(`UPDATE cashback_quotes SET quote_amount = 30`)).rejects.toThrow(/append-only/);
    await expect(q(`UPDATE cashback_accounts SET balance = -1`)).rejects.toThrow();
  });

  it("lets finance reverse a disputed reward once", async () => {
    const { transaction } = await buy(100);
    await confirm(transaction.id);
    await engine.awardBillCashback(transaction.id);
    expect(await engine.reverseCashbackByAdmin(transaction.id, "admin:1", "customer disputed the purchase")).toEqual({ reversed: 10 });
    expect(await engine.reverseCashbackByAdmin(transaction.id, "admin:1", "again")).toHaveProperty("error");
    expect(await cashback()).toBe(0);
  });
});

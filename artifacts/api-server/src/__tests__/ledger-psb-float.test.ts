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

const { doubleEntryLedgerCommands, ledgerSeedCommands, POSTING_RULES } = await import(
  "../migrate_double_entry_ledger.js"
);
const { postPlatformPair, postTransferSettlement } = await import("../ledgerPost.js");
const { verifyLedger, psbFloatPosition, describeVerification } = await import("../ledgerVerify.js");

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

async function balanceOf(code: string): Promise<number> {
  const r = await client.query<{ m: string }>(
    `SELECT COALESCE(b.balance_minor, 0)::bigint AS m
       FROM ledger_accounts a LEFT JOIN ledger_account_balances b ON b.account_id = a.id
      WHERE a.code = $1`,
    [code],
  );
  return Number(r.rows[0]?.m ?? 0);
}

async function verifiedInboundSettlement(opts: {
  wallet: number;
  grossNgn: number;
  feeNgn: number;
  providerRef: string;
  balanceBefore: number;
}) {
  const net = opts.grossNgn - opts.feeNgn;
  await client.query(
    `INSERT INTO transactions
       (to_wallet_id, amount, type, status, gateway_transaction_reference,
        available_balance_before, available_balance_after, direction)
     VALUES ($1, $2::numeric, 'funding', 'completed', $3, $4::numeric, $5::numeric, 'CREDIT')`,
    [
      opts.wallet,
      net.toFixed(2),
      opts.providerRef,
      opts.balanceBefore.toFixed(2),
      (opts.balanceBefore + net).toFixed(2),
    ],
  );
  await client.query(`UPDATE wallets SET balance = $1::numeric WHERE id = $2`, [
    (opts.balanceBefore + net).toFixed(2),
    opts.wallet,
  ]);
  if (opts.feeNgn > 0) {
    await postPlatformPair({
      ref: `inbound:fee:${opts.providerRef}`,
      kind: "inbound_fee",
      debitCode: "cash:psb:float",
      creditCode: "income:fees",
      amountMinor: Math.round(opts.feeNgn * 100),
      sourceTable: "platform_revenue",
      sourceId: opts.providerRef,
    });
  }
}

async function seedWallet(): Promise<number> {
  const r = await client.query<{ id: number }>(
    `INSERT INTO wallets (user_id, balance) VALUES ('u1', 0.00) RETURNING id`,
  );
  return r.rows[0]!.id;
}

describe("the posting rules encode the authoritative flow", () => {
  it("routes verified inbound settlement to the float, not to an in-transit account", async () => {
    const rules = POSTING_RULES.filter((r: any) => r.txnType === "funding" || r.txnType === "topup");
    expect(rules).toHaveLength(2);
    for (const r of rules as any[]) {
      expect(r.walletSide).toBe("CREDIT");
      expect(r.counterCode).toBe("cash:psb:float");
    }
  });

  it("leaves no rule pointing at the historical in-transit account", async () => {
    const stillPointing = (POSTING_RULES as any[]).filter(
      (r) => r.counterCode === "cash:in_transit:psb",
    );
    expect(stillPointing).toEqual([]);
  });
});

describe("a verified inbound settlement", () => {
  it("puts the GROSS in the float and owes the customer only the NET", async () => {
    const w = await seedWallet();
    await verifiedInboundSettlement({
      wallet: w,
      grossNgn: 10000,
      feeNgn: 25,
      providerRef: "PSB-REF-1",
      balanceBefore: 0,
    });

    expect(await balanceOf("cash:psb:float")).toBe(1000000);
    expect(await balanceOf(`liability:wallet:${w}`)).toBe(997500);
    expect(await balanceOf("income:fees")).toBe(2500);
    expect(await balanceOf("cash:in_transit:psb")).toBe(0);

    const v = await verifyLedger(q);
    expect(v.trialBalanceMinor).toBe(0);
    expect(v.balanced).toBe(true);
  });

  it("keeps the float traceable to the provider reference it was verified against", async () => {
    const w = await seedWallet();
    await verifiedInboundSettlement({
      wallet: w,
      grossNgn: 5000,
      feeNgn: 0,
      providerRef: "PSB-REF-TRACE",
      balanceBefore: 0,
    });

    const r = await client.query<{ ref: string; source_id: string }>(
      `SELECT lt.ref, lt.source_id
         FROM ledger_entries e
         JOIN ledger_transactions lt ON lt.id = e.transaction_id
         JOIN ledger_accounts a ON a.id = e.account_id
        WHERE a.code = 'cash:psb:float'`,
    );
    expect(r.rows).toHaveLength(1);
    const back = await client.query<{ gateway_transaction_reference: string }>(
      `SELECT gateway_transaction_reference FROM transactions WHERE id = $1::int`,
      [r.rows[0]!.source_id],
    );
    expect(back.rows[0]!.gateway_transaction_reference).toBe("PSB-REF-TRACE");
  });

  it("is not a customer balance — the float holds the pool, each wallet holds its own", async () => {
    const a = await seedWallet();
    const b = await seedWallet();
    await verifiedInboundSettlement({ wallet: a, grossNgn: 3000, feeNgn: 0, providerRef: "R-A", balanceBefore: 0 });
    await verifiedInboundSettlement({ wallet: b, grossNgn: 7000, feeNgn: 0, providerRef: "R-B", balanceBefore: 0 });

    expect(await balanceOf("cash:psb:float")).toBe(1000000);
    expect(await balanceOf(`liability:wallet:${a}`)).toBe(300000);
    expect(await balanceOf(`liability:wallet:${b}`)).toBe(700000);

    const p = await psbFloatPosition(q);
    expect(p.floatMinor).toBe(1000000);
    expect(p.customerLiabilitiesMinor).toBe(1000000);
    expect(p.backingShortfallMinor).toBe(0);
  });
});

describe("the float is relieved when money leaves", () => {
  it("falls by the payout when a transfer settles, and the books stay whole", async () => {
    const w = await seedWallet();
    await verifiedInboundSettlement({ wallet: w, grossNgn: 10000, feeNgn: 0, providerRef: "R-1", balanceBefore: 0 });

    await client.query(
      `INSERT INTO transactions
         (from_wallet_id, amount, type, status, gateway_transaction_reference,
          available_balance_before, available_balance_after, direction)
       VALUES ($1, 950.00, 'bank_transfer', 'pending', 'PP-XFER-5', 10000.00, 9050.00, 'DEBIT')`,
      [w],
    );
    await client.query(`UPDATE wallets SET balance = 9050.00 WHERE id = $1`, [w]);
    await postTransferSettlement({ transferId: 5, amount: "900.00", fee: "50.00" });

    expect(await balanceOf("cash:psb:float")).toBe(910000);
    expect(await balanceOf("asset:payouts_in_flight")).toBe(0);
    expect(await balanceOf("income:fees")).toBe(5000);
    expect(await balanceOf(`liability:wallet:${w}`)).toBe(905000);

    const p = await psbFloatPosition(q);
    expect(p.recordedCashMinor - p.customerLiabilitiesMinor).toBe(5000);
    expect(p.backingShortfallMinor).toBe(-5000);
    expect((await verifyLedger(q)).balanced).toBe(true);
  });
});

describe("history is preserved and classified, never invented", () => {
  it("reports an unswept historical in-transit position separately from the float", async () => {
    const w = await seedWallet();
    await postPlatformPair({
      ref: "legacy:inbound:1",
      kind: "historical_inbound",
      debitCode: "cash:in_transit:psb",
      creditCode: "equity:opening_balance",
      amountMinor: 4200000,
      sourceTable: "transactions",
      sourceId: "0",
    });
    await verifiedInboundSettlement({ wallet: w, grossNgn: 1000, feeNgn: 0, providerRef: "R-N", balanceBefore: 0 });

    const p = await psbFloatPosition(q);
    expect(p.floatMinor).toBe(100000);
    expect(p.historicalInTransitMinor).toBe(4200000);
    expect(p.recordedCashMinor).toBe(4300000);

    expect(describeVerification(await verifyLedger(q))).toMatch(/unsweptHistoricalInTransit=/);
  });

  it("does not sweep the historical position into the float", async () => {
    await postPlatformPair({
      ref: "legacy:inbound:2",
      kind: "historical_inbound",
      debitCode: "cash:in_transit:psb",
      creditCode: "equity:opening_balance",
      amountMinor: 500000,
      sourceTable: "transactions",
      sourceId: "0",
    });
    const p = await psbFloatPosition(q);
    expect(p.floatMinor).toBe(0);
    expect(p.historicalInTransitMinor).toBe(500000);
  });
});

describe("the provider link is stated as unproven, not omitted", () => {
  it("always reports reconciled=false with a reason while no provider figure exists", async () => {
    const w = await seedWallet();
    await verifiedInboundSettlement({ wallet: w, grossNgn: 1000, feeNgn: 0, providerRef: "R-X", balanceBefore: 0 });

    const p = await psbFloatPosition(q);
    expect((await verifyLedger(q)).balanced).toBe(true);
    expect(p.reconciled).toBe(false);
    expect(p.providerBalanceMinor).toBeNull();
    expect(p.providerBalanceStatus).toBe("UNAVAILABLE_NO_PROVIDER_ENDPOINT");
    expect(p.reason).toMatch(/NOT PROVEN/);
  });

  it("says so in the verdict line even when everything else is clean", async () => {
    const v = await verifyLedger(q);
    expect(v.balanced).toBe(true);
    expect(describeVerification(v)).toMatch(/^LEDGER OK/);
    expect(describeVerification(v)).toMatch(/psbRecordedCash=.*customerLiabilities=/);
    expect(describeVerification(v)).toMatch(/UNAVAILABLE_NO_PROVIDER_ENDPOINT/);
  });
});

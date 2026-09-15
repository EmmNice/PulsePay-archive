/**
 * THE DOUBLE-ENTRY JOURNAL — invariants, every money path, and the historical backfill.
 * ═════════════════════════════════════════════════════════════════════════════════════
 *
 * Runs against PGlite, which is real PostgreSQL: `plpgsql`, `CONSTRAINT TRIGGER …
 * DEFERRABLE INITIALLY DEFERRED` and `BEFORE UPDATE OR DELETE` triggers were all verified
 * to behave identically there before this suite was written, so the enforcement being
 * tested is the enforcement that ships.
 *
 * The DDL is imported from `migrate_double_entry_ledger.ts` rather than restated, so these
 * tests cannot pass against a schema that differs from the one deployed.
 *
 * Genuine concurrency cannot be expressed on a single connection and is proved separately
 * by `ledger-double-entry-concurrency.db.test.ts` against a real multi-connection server.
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

const { doubleEntryLedgerCommands, ledgerSeedCommands, CORE_ACCOUNTS, POSTING_RULES } =
  await import("../migrate_double_entry_ledger.js");
const {
  runBackfillOn,
  trialBalanceMinor,
  computeWalletResiduals,
  replayRecordedTransactions,
} = await import("../ledgerBackfill.js");
const { verifyLedger, describeVerification, cacheDisagreements, walletDisagreements } =
  await import("../ledgerVerify.js");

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

/** A thin BackfillQueryable over PGlite. */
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
  // Append-only triggers block DELETE, so the journal is torn down by dropping it.
  await client.exec(`
    DROP TRIGGER IF EXISTS transactions_post_to_ledger ON transactions;
    DROP TRIGGER IF EXISTS transactions_post_to_ledger_after_update ON transactions;
    DROP TRIGGER IF EXISTS ledger_entries_append_only ON ledger_entries;
    DROP TRIGGER IF EXISTS ledger_transactions_append_only ON ledger_transactions;
    TRUNCATE ledger_entries, ledger_transactions, ledger_account_balances RESTART IDENTITY;
    -- The poster's skip worklist. Counts against verifyLedger().balanced, so it has to be
    -- reset between cases or a skip recorded by one test fails reconciliation in the next.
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

/** Insert a transactions row the way the money primitives do, with balance snapshots. */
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

async function accountBalance(code: string): Promise<number> {
  const r = await client.query<{ b: string }>(
    `SELECT COALESCE(b.balance_minor, 0)::bigint AS b
       FROM ledger_accounts a LEFT JOIN ledger_account_balances b ON b.account_id = a.id
      WHERE a.code = $1`,
    [code],
  );
  return Number(r.rows[0]?.b ?? 0);
}

async function entriesFor(txnRef: string) {
  const r = await client.query<{ code: string; direction: string; amount_minor: string }>(
    `SELECT a.code, e.direction, e.amount_minor
       FROM ledger_transactions t
       JOIN ledger_entries e ON e.transaction_id = t.id
       JOIN ledger_accounts a ON a.id = e.account_id
      WHERE t.ref = $1 ORDER BY e.direction`,
    [txnRef],
  );
  return r.rows.map((x) => ({ code: x.code, dir: x.direction, minor: Number(x.amount_minor) }));
}

// ═══════════════════════════════════════════════════════════════════════════════
describe("the chart of accounts and rules are installed as declared", () => {
  it("seeds every core account with the correct normal side", async () => {
    for (const a of CORE_ACCOUNTS) {
      const r = await client.query<{ type: string; normal_side: string; allow_negative: boolean }>(
        `SELECT type, normal_side, allow_negative FROM ledger_accounts WHERE code = $1`,
        [a.code],
      );
      expect(r.rows.length, `${a.code} missing`).toBe(1);
      expect(r.rows[0]!.type).toBe(a.type);
      // Assets and expenses rise on a debit; everything else rises on a credit.
      expect(r.rows[0]!.normal_side).toBe(
        a.type === "ASSET" || a.type === "EXPENSE" ? "DEBIT" : "CREDIT",
      );
      expect(r.rows[0]!.allow_negative).toBe(a.allowNegative);
    }
  });

  it("grows both sides of the balance sheet on an inbound deposit", async () => {
    /*
     * Money arriving increases what we hold (cash asset, debited) and increases what we
     * owe the customer (liability, credited). Both sides go up by the same amount — which
     * is the whole point of double entry, and is why a funding cannot be recorded without
     * naming where the cash landed.
     */
    const w = await seedWallet("0.00");
    await moneyRow({ type: "funding", to: w, amount: "10.00", before: "0.00", after: "10.00" });
    /*
     * The cash lands in the FLOAT. This asserted `cash:in_transit:psb` while funding was posted
     * there awaiting a sweep that does not exist — the NUBAN is a virtual address onto the pooled
     * float, and by the time this posting happens 9PSB has settled and we have verified it
     * server-to-server. See the note on the rule in migrate_double_entry_ledger.ts.
     */
    expect(await accountBalance("cash:psb:float")).toBe(1000);
    expect(await accountBalance("cash:in_transit:psb")).toBe(0);
    expect(await accountBalance(`liability:wallet:${w}`)).toBe(1000);
    expect(await trialBalanceMinor(q)).toBe(0);
  });

  it("maps every posting rule to an account that exists", async () => {
    for (const rule of POSTING_RULES) {
      const r = await client.query(`SELECT 1 FROM ledger_accounts WHERE code = $1`, [
        rule.counterCode,
      ]);
      expect(r.rows.length, `rule ${rule.txnType} -> missing account ${rule.counterCode}`).toBe(1);
    }
  });
});

describe("every money path posts a balanced pair to the right accounts", () => {
  const cases: Array<{
    label: string;
    type: string;
    side: "DEBIT" | "CREDIT";
    counter: string;
    amount: string;
  }> = [
    { label: "external inflow", type: "funding", side: "CREDIT", counter: "cash:psb:float", amount: "5000.00" },
    { label: "external payout", type: "bank_transfer", side: "DEBIT", counter: "asset:payouts_in_flight", amount: "1000.00" },
    { label: "airtime (VAS)", type: "airtime", side: "DEBIT", counter: "asset:vas_prepaid", amount: "190.00" },
    { label: "data (VAS)", type: "data", side: "DEBIT", counter: "asset:vas_prepaid", amount: "350.00" },
    { label: "cable (VAS)", type: "cable", side: "DEBIT", counter: "asset:vas_prepaid", amount: "4600.00" },
    { label: "electricity (VAS)", type: "electricity", side: "DEBIT", counter: "asset:vas_prepaid", amount: "1200.00" },
    { label: "bill refund", type: "bill_refund", side: "CREDIT", counter: "asset:vas_prepaid", amount: "190.00" },
    { label: "payout reversal", type: "reversal", side: "CREDIT", counter: "asset:payouts_in_flight", amount: "100.00" },
    { label: "card funding", type: "card_funding", side: "DEBIT", counter: "asset:card_at_issuer", amount: "2000.00" },
    { label: "card withdrawal", type: "card_withdrawal", side: "CREDIT", counter: "asset:card_at_issuer", amount: "1477.50" },
    { label: "card issuance fee", type: "card_issuance_fee", side: "DEBIT", counter: "income:fees", amount: "2500.00" },
    { label: "card maintenance fee", type: "card_maintenance_fee", side: "DEBIT", counter: "income:fees", amount: "3045.00" },
    { label: "card failed-txn fee", type: "card_failed_txn_fee", side: "DEBIT", counter: "income:fees", amount: "1500.00" },
    { label: "vault deposit", type: "vault_deposit", side: "DEBIT", counter: "liability:vault", amount: "5000.00" },
    { label: "vault withdrawal", type: "vault_withdrawal", side: "CREDIT", counter: "liability:vault", amount: "5000.00" },
    { label: "vault break penalty", type: "vault_break_penalty", side: "DEBIT", counter: "income:fees", amount: "125.00" },
  ];

  it.each(cases)("$label posts DR/CR against $counter", async (c) => {
    const w = await seedWallet("100000.00");
    const minor = Math.round(Number(c.amount) * 100);
    const before = "50000.00";
    const after = (c.side === "DEBIT" ? 50000 - Number(c.amount) : 50000 + Number(c.amount)).toFixed(2);
    const id = await moneyRow({
      type: c.type,
      amount: c.amount,
      from: c.side === "DEBIT" ? w : null,
      to: c.side === "CREDIT" ? w : null,
      before,
      after,
    });

    const entries = await entriesFor(`tx:${id}`);
    expect(entries.length).toBe(2);
    const dr = entries.find((e) => e.dir === "DEBIT")!;
    const cr = entries.find((e) => e.dir === "CREDIT")!;
    expect(dr.minor).toBe(minor);
    expect(cr.minor).toBe(minor);

    if (c.side === "DEBIT") {
      expect(dr.code).toBe(`liability:wallet:${w}`);
      expect(cr.code).toBe(c.counter);
    } else {
      expect(cr.code).toBe(`liability:wallet:${w}`);
      expect(dr.code).toBe(c.counter);
    }
    expect(await trialBalanceMinor(q)).toBe(0);
  });

  it("books a manual admin credit against goodwill, so the money has a source", async () => {
    const w = await seedWallet("0.00");
    const id = await moneyRow({
      type: "credit",
      amount: "10000.00",
      to: w,
      before: "0.00",
      after: "10000.00",
    });
    const entries = await entriesFor(`tx:${id}`);
    // This is the entry that makes "Hhjjjj" visible as a cost instead of a deposit.
    expect(entries.find((e) => e.dir === "DEBIT")!.code).toBe("expense:goodwill");
    expect(entries.find((e) => e.dir === "CREDIT")!.code).toBe(`liability:wallet:${w}`);
    expect(await accountBalance("expense:goodwill")).toBe(1000000);
    expect(await trialBalanceMinor(q)).toBe(0);
  });

  it("nets internal transfer clearing to zero across both legs", async () => {
    const a = await seedWallet("6088.00");
    const b = await seedWallet("0.00");
    // Both legs carry both wallet ids, exactly as the transfer route writes them.
    await moneyRow({ type: "transfer_out", amount: "500.00", from: a, to: b, before: "6088.00", after: "5588.00" });
    await moneyRow({ type: "transfer_in", amount: "500.00", from: a, to: b, before: "0.00", after: "500.00" });

    expect(await accountBalance(`liability:wallet:${a}`)).toBe(-50000);
    expect(await accountBalance(`liability:wallet:${b}`)).toBe(50000);
    // The clearing account is the proof the transfer had two legs.
    expect(await accountBalance("liability:internal_clearing")).toBe(0);
    expect(await trialBalanceMinor(q)).toBe(0);
  });

  it("leaves clearing non-zero when a transfer has only one leg", async () => {
    const a = await seedWallet("1000.00");
    const b = await seedWallet("0.00");
    await moneyRow({ type: "transfer_out", amount: "500.00", from: a, to: b, before: "1000.00", after: "500.00" });
    // A one-legged transfer is precisely what reconciliation must be able to see.
    expect(await accountBalance("liability:internal_clearing")).toBe(50000);
    expect(await trialBalanceMinor(q)).toBe(0);
  });
});

describe("movement is derived from the recorded balances, not from status", () => {
  it("posts a refunded bill purchase, because the money genuinely left", async () => {
    // Transaction 36 in production: cable ₦1,200, status 'refunded', moved 18620 -> 17420.
    const w = await seedWallet("18620.00");
    const id = await moneyRow({
      type: "cable",
      amount: "1200.00",
      from: w,
      before: "18620.00",
      after: "17420.00",
      status: "refunded",
    });
    const entries = await entriesFor(`tx:${id}`);
    expect(entries.length).toBe(2);
    expect(entries.find((e) => e.dir === "DEBIT")!.code).toBe(`liability:wallet:${w}`);
    expect(await accountBalance(`liability:wallet:${w}`)).toBe(-120000);
  });

  it("posts nothing when the balance did not move", async () => {
    const w = await seedWallet("500.00");
    const id = await moneyRow({
      type: "cable",
      amount: "1200.00",
      from: w,
      before: "500.00",
      after: "500.00",
      status: "failed",
    });
    expect(await entriesFor(`tx:${id}`)).toHaveLength(0);
  });

  it("ignores a non-completed row that carries no balance snapshots", async () => {
    const w = await seedWallet("500.00");
    const id = await moneyRow({ type: "bank_transfer", amount: "150.00", from: w, status: "pending" });
    expect(await entriesFor(`tx:${id}`)).toHaveLength(0);
  });

  it("falls back to amount and status when snapshots are absent", async () => {
    const w = await seedWallet("500.00");
    const id = await moneyRow({ type: "airtime", amount: "97.00", from: w, status: "completed" });
    const entries = await entriesFor(`tx:${id}`);
    expect(entries).toHaveLength(2);
    expect(entries[0]!.minor).toBe(9700);
  });

  it("trusts the snapshot direction over the rule when they disagree", async () => {
    // A row typed as a debit whose balances went UP is a credit. The snapshot wins,
    // because it is what the code that moved the money recorded at the time.
    const w = await seedWallet("1000.00");
    const id = await moneyRow({
      type: "airtime",
      amount: "100.00",
      from: w,
      before: "1000.00",
      after: "1100.00",
    });
    const entries = await entriesFor(`tx:${id}`);
    expect(entries.find((e) => e.dir === "CREDIT")!.code).toBe(`liability:wallet:${w}`);
  });
});

describe("append-only is enforced by the database", () => {
  it("refuses UPDATE on ledger_entries", async () => {
    const w = await seedWallet("100.00");
    await moneyRow({ type: "airtime", amount: "50.00", from: w, before: "100.00", after: "50.00" });
    await expect(client.exec(`UPDATE ledger_entries SET amount_minor = 1`)).rejects.toThrow(
      /append-only/i,
    );
  });

  it("refuses DELETE on ledger_entries", async () => {
    const w = await seedWallet("100.00");
    await moneyRow({ type: "airtime", amount: "50.00", from: w, before: "100.00", after: "50.00" });
    await expect(client.exec(`DELETE FROM ledger_entries`)).rejects.toThrow(/append-only/i);
  });

  it("refuses UPDATE and DELETE on ledger_transactions", async () => {
    const w = await seedWallet("100.00");
    await moneyRow({ type: "airtime", amount: "50.00", from: w, before: "100.00", after: "50.00" });
    await expect(client.exec(`UPDATE ledger_transactions SET kind = 'x'`)).rejects.toThrow(/append-only/i);
    await expect(client.exec(`DELETE FROM ledger_transactions`)).rejects.toThrow(/append-only/i);
  });
});

describe("debits must equal credits", () => {
  it("refuses an unbalanced journal transaction at commit", async () => {
    await expect(
      (async () => {
        await client.exec("BEGIN");
        try {
          await client.query(
            `INSERT INTO ledger_transactions (ref, kind) VALUES ('manual:unbalanced', 'test')`,
          );
          await client.query(`
            INSERT INTO ledger_entries (transaction_id, account_id, direction, amount_minor, currency)
            SELECT t.id, a.id, 'DEBIT', 500, 'NGN'
              FROM ledger_transactions t, ledger_accounts a
             WHERE t.ref = 'manual:unbalanced' AND a.code = 'income:fees'`);
          await client.query(`
            INSERT INTO ledger_entries (transaction_id, account_id, direction, amount_minor, currency)
            SELECT t.id, a.id, 'CREDIT', 499, 'NGN'
              FROM ledger_transactions t, ledger_accounts a
             WHERE t.ref = 'manual:unbalanced' AND a.code = 'expense:goodwill'`);
          await client.exec("COMMIT");
        } catch (e) {
          await client.exec("ROLLBACK");
          throw e;
        }
      })(),
    ).rejects.toThrow(/unbalanced/i);
  });

  it("refuses a single-legged journal transaction at commit", async () => {
    await expect(
      (async () => {
        await client.exec("BEGIN");
        try {
          await client.query(`INSERT INTO ledger_transactions (ref, kind) VALUES ('manual:one-leg', 'test')`);
          await client.query(`
            INSERT INTO ledger_entries (transaction_id, account_id, direction, amount_minor, currency)
            SELECT t.id, a.id, 'DEBIT', 500, 'NGN'
              FROM ledger_transactions t, ledger_accounts a
             WHERE t.ref = 'manual:one-leg' AND a.code = 'income:fees'`);
          await client.exec("COMMIT");
        } catch (e) {
          await client.exec("ROLLBACK");
          throw e;
        }
      })(),
    ).rejects.toThrow(/unbalanced/i);
  });

  it.each([
    ["zero", "0"],
    ["negative", "-500"],
  ])("refuses a %s entry amount", async (_l, amt) => {
    await expect(
      client.query(
        `INSERT INTO ledger_entries (transaction_id, account_id, direction, amount_minor, currency)
         SELECT 1, a.id, 'DEBIT', ${amt}, 'NGN' FROM ledger_accounts a WHERE a.code = 'income:fees'`,
      ),
    ).rejects.toThrow();
  });
});

describe("idempotency and replay", () => {
  it("posts one journal transaction however many times a row is replayed", async () => {
    const w = await seedWallet("1000.00");
    const id = await moneyRow({ type: "airtime", amount: "100.00", from: w, before: "1000.00", after: "900.00" });

    for (let i = 0; i < 5; i++) {
      await client.query(`SELECT ledger_post_transaction($1::bigint)`, [id]);
    }
    const r = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ledger_transactions WHERE ref = $1`,
      [`tx:${id}`],
    );
    expect(r.rows[0]!.n).toBe(1);
    expect(await entriesFor(`tx:${id}`)).toHaveLength(2);
    expect(await accountBalance(`liability:wallet:${w}`)).toBe(-10000);
  });

  it("reports 0 for a replay that posted nothing, so callers can tell", async () => {
    const w = await seedWallet("1000.00");
    const id = await moneyRow({ type: "airtime", amount: "100.00", from: w, before: "1000.00", after: "900.00" });
    const again = await client.query<{ r: string }>(
      `SELECT ledger_post_transaction($1::bigint) AS r`,
      [id],
    );
    expect(Number(again.rows[0]!.r)).toBe(0);
  });

  it("refuses a duplicate ref outright", async () => {
    await client.query(`INSERT INTO ledger_transactions (ref, kind) VALUES ('dup:1', 'test')`);
    await expect(
      client.query(`INSERT INTO ledger_transactions (ref, kind) VALUES ('dup:1', 'test')`),
    ).rejects.toThrow();
  });
});

describe("unmapped transaction types are surfaced, never dropped", () => {
  it("posts against a labelled suspense account and stays balanced", async () => {
    const w = await seedWallet("1000.00");
    const id = await moneyRow({
      type: "some_future_type",
      amount: "250.00",
      from: w,
      before: "1000.00",
      after: "750.00",
    });
    const entries = await entriesFor(`tx:${id}`);
    expect(entries).toHaveLength(2);
    expect(entries.map((e) => e.code)).toContain("suspense:unmapped");
    const meta = await client.query<{ unmapped: string; txn_type: string }>(
      `SELECT metadata->>'unmapped' AS unmapped, metadata->>'txn_type' AS txn_type
         FROM ledger_transactions WHERE ref = $1`,
      [`tx:${id}`],
    );
    expect(meta.rows[0]!.unmapped).toBe("true");
    expect(meta.rows[0]!.txn_type).toBe("some_future_type");
    expect(await trialBalanceMinor(q)).toBe(0);
  });
});

describe("fractional, boundary and malformed amounts", () => {
  it("converts kobo exactly, with no floating-point drift", async () => {
    const w = await seedWallet("1000.00");
    for (const [amt, minor] of [
      ["0.01", 1],
      ["0.10", 10],
      ["0.30", 30],
      ["1.41", 141],
      ["2999.99", 299999],
    ] as Array<[string, number]>) {
      const id = await moneyRow({
        type: "airtime",
        amount: amt,
        from: w,
        before: "1000.00",
        after: (1000 - Number(amt)).toFixed(2),
      });
      const entries = await entriesFor(`tx:${id}`);
      expect(entries[0]!.minor, `₦${amt}`).toBe(minor);
    }
  });

  it("keeps the book balanced across a long mixed sequence", async () => {
    const w = await seedWallet("100000.00");
    let bal = 100000;
    const seq: Array<[string, number]> = [
      ["funding", 5000], ["airtime", -190], ["data", -350], ["cable", -4600],
      ["bill_refund", 4600], ["card_funding", -2000], ["card_withdrawal", 1477.5],
      ["credit", 10000], ["bank_transfer", -1000], ["reversal", 1000],
      ["vault_deposit", -5000], ["vault_withdrawal", 5000], ["card_maintenance_fee", -3045],
      ["electricity", -1200], ["bill_refund", 1200], ["card_issuance_fee", -2500],
      ["card_issuance_refund", 2500], ["vault_break_penalty", -125],
    ];
    for (const [type, delta] of seq) {
      const before = bal;
      bal = Number((bal + delta).toFixed(2));
      await moneyRow({
        type,
        amount: Math.abs(delta).toFixed(2),
        from: delta < 0 ? w : null,
        to: delta > 0 ? w : null,
        before: before.toFixed(2),
        after: bal.toFixed(2),
      });
    }
    expect(await trialBalanceMinor(q)).toBe(0);
    // The journal's derived customer balance equals the wallet's closing balance.
    expect(await accountBalance(`liability:wallet:${w}`)).toBe(
      Math.round((bal - 100000) * 100),
    );
  });
});

describe("negative balances: what blocks, and what reports", () => {
  /*
   * The customer protection is the CHECK constraint on `wallets.balance`, proven in
   * ledger-overspend-invariant.test.ts. The journal is a derived view, and it must never
   * be able to REFUSE a payment the authoritative ledger already approved — so a negative
   * derived customer balance is reported, not thrown. See the long note in the poster.
   */
  it("does not let the journal refuse a money path it cannot explain", async () => {
    const w = await seedWallet("100.00");
    // No opening balance posted, so the journal has no history for this wallet at all.
    const id = await moneyRow({
      type: "airtime",
      amount: "150.00",
      from: w,
      before: "100.00",
      after: "-50.00",
    });
    // The posting succeeds — the mirror records what happened rather than blocking it.
    expect(await entriesFor(`tx:${id}`)).toHaveLength(2);
    expect(await accountBalance(`liability:wallet:${w}`)).toBe(-15000);
    expect(await trialBalanceMinor(q)).toBe(0);
  });

  it("still enforces non-negativity on an account marked allow_negative = false", async () => {
    // Proves the guard trigger itself works, which is what phase 2 flips on for customer
    // accounts once the journal becomes authoritative.
    await client.query(
      `INSERT INTO ledger_accounts (code, name, type, currency, normal_side, allow_negative)
       VALUES ('test:strict', 'strict', 'LIABILITY', 'NGN', 'CREDIT', false)`,
    );
    await expect(
      client.query(
        `INSERT INTO ledger_account_balances (account_id, balance_minor)
         SELECT id, -1 FROM ledger_accounts WHERE code = 'test:strict'`,
      ),
    ).rejects.toThrow(/may not go negative/i);
  });
});

describe("historical backfill", () => {
  it("replays recorded history, then labels what it cannot explain", async () => {
    // Build history the way it exists in production: rows that explain part of the
    // balance, and a stored balance that is higher than the rows account for.
    const w = await seedWallet("0.00");
    await client.exec(`DROP TRIGGER IF EXISTS transactions_post_to_ledger ON transactions`);
    await moneyRow({ type: "funding", to: w, amount: "1000.00", before: "0.00", after: "1000.00" });
    await moneyRow({ type: "airtime", amount: "200.00", from: w, before: "1000.00", after: "800.00" });
    // The stored balance is ₦5,000 above what the rows explain — the shape of the
    // wallet-1 CONTINUITY_BREAK.
    await client.query(`UPDATE wallets SET balance = 5800.00 WHERE id = $1`, [w]);

    const report = await runBackfillOn(q);

    expect(report.transactionsSeen).toBe(2);
    expect(report.transactionsPosted).toBe(2);
    expect(report.trialBalanceMinor).toBe(0);

    // The residual is reported, not hidden.
    expect(report.walletsWithResidual).toHaveLength(1);
    expect(report.walletsWithResidual[0]!.residualMinor).toBe(500000);
    expect(report.openingResidualTotalMinor).toBe(500000);

    // And it is booked against equity, labelled as unexplained.
    const opening = await entriesFor(`opening:wallet:${w}`);
    expect(opening).toHaveLength(2);
    expect(opening.find((e) => e.dir === "DEBIT")!.code).toBe("equity:opening_balance");
    expect(opening.find((e) => e.dir === "CREDIT")!.code).toBe(`liability:wallet:${w}`);

    const meta = await client.query<{ reason: string; note: string }>(
      `SELECT metadata->>'reason' AS reason, metadata->>'note' AS note
         FROM ledger_transactions WHERE ref = $1`,
      [`opening:wallet:${w}`],
    );
    expect(meta.rows[0]!.reason).toMatch(/unexplained residual/i);
    expect(meta.rows[0]!.note).toMatch(/NOT a reconstructed transaction/i);

    // After the opening entry the journal derives exactly the stored balance.
    expect(await accountBalance(`liability:wallet:${w}`)).toBe(580000);
    expect(await computeWalletResiduals(q)).toHaveLength(0);
  });

  it("does not touch the customer's stored balance", async () => {
    const w = await seedWallet("0.00");
    await client.exec(`DROP TRIGGER IF EXISTS transactions_post_to_ledger ON transactions`);
    await moneyRow({ type: "funding", to: w, amount: "100.00", before: "0.00", after: "100.00" });
    await client.query(`UPDATE wallets SET balance = 999.99 WHERE id = $1`, [w]);

    await runBackfillOn(q);

    const after = await client.query<{ balance: string }>(
      `SELECT balance FROM wallets WHERE id = $1`,
      [w],
    );
    expect(after.rows[0]!.balance).toBe("999.99");
  });

  it("invents no journal transactions beyond one labelled opening entry per wallet", async () => {
    const w = await seedWallet("0.00");
    await client.exec(`DROP TRIGGER IF EXISTS transactions_post_to_ledger ON transactions`);
    await moneyRow({ type: "funding", to: w, amount: "100.00", before: "0.00", after: "100.00" });
    await client.query(`UPDATE wallets SET balance = 250.00 WHERE id = $1`, [w]);

    await runBackfillOn(q);

    const kinds = await client.query<{ kind: string; n: number }>(
      `SELECT kind, count(*)::int AS n FROM ledger_transactions GROUP BY kind ORDER BY kind`,
    );
    // Exactly the replayed row plus one opening entry. Nothing else.
    expect(kinds.rows).toEqual([
      { kind: "funding", n: 1 },
      { kind: "opening_imbalance", n: 1 },
    ]);
  });

  it("is idempotent — a second run posts nothing new", async () => {
    const w = await seedWallet("0.00");
    await client.exec(`DROP TRIGGER IF EXISTS transactions_post_to_ledger ON transactions`);
    await moneyRow({ type: "funding", to: w, amount: "100.00", before: "0.00", after: "100.00" });
    await client.query(`UPDATE wallets SET balance = 400.00 WHERE id = $1`, [w]);

    await runBackfillOn(q);
    const first = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ledger_entries`);
    const second = await runBackfillOn(q);
    const after = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ledger_entries`);

    expect(after.rows[0]!.n).toBe(first.rows[0]!.n);
    expect(second.transactionsPosted).toBe(0);
    expect(second.openingResidualTotalMinor).toBe(0);
    expect(await trialBalanceMinor(q)).toBe(0);
  });

  it("needs no opening entry when history explains the balance exactly", async () => {
    const w = await seedWallet("0.00");
    await client.exec(`DROP TRIGGER IF EXISTS transactions_post_to_ledger ON transactions`);
    await moneyRow({ type: "funding", to: w, amount: "1000.00", before: "0.00", after: "1000.00" });
    await moneyRow({ type: "airtime", amount: "250.00", from: w, before: "1000.00", after: "750.00" });
    await client.query(`UPDATE wallets SET balance = 750.00 WHERE id = $1`, [w]);

    const report = await runBackfillOn(q);
    expect(report.walletsWithResidual).toHaveLength(0);
    expect(report.openingResidualTotalMinor).toBe(0);
    const opening = await client.query(
      `SELECT 1 FROM ledger_transactions WHERE kind = 'opening_imbalance'`,
    );
    expect(opening.rows).toHaveLength(0);
  });

  it("handles a residual in the other direction (stored below derived)", async () => {
    const w = await seedWallet("0.00");
    await client.exec(`DROP TRIGGER IF EXISTS transactions_post_to_ledger ON transactions`);
    await moneyRow({ type: "funding", to: w, amount: "1000.00", before: "0.00", after: "1000.00" });
    await client.query(`UPDATE wallets SET balance = 400.00 WHERE id = $1`, [w]);

    const report = await runBackfillOn(q);
    expect(report.walletsWithResidual[0]!.residualMinor).toBe(-60000);
    const opening = await entriesFor(`opening:wallet:${w}`);
    // Stored below derived: the customer's liability is reduced, equity absorbs it.
    expect(opening.find((e) => e.dir === "DEBIT")!.code).toBe(`liability:wallet:${w}`);
    expect(opening.find((e) => e.dir === "CREDIT")!.code).toBe("equity:opening_balance");
    expect(await trialBalanceMinor(q)).toBe(0);
    expect(await computeWalletResiduals(q)).toHaveLength(0);
  });

  it("counts and names unmapped types encountered during replay", async () => {
    const w = await seedWallet("0.00");
    await client.exec(`DROP TRIGGER IF EXISTS transactions_post_to_ledger ON transactions`);
    await moneyRow({ type: "legacy_mystery", amount: "75.00", from: w, before: "100.00", after: "25.00" });
    await client.query(`UPDATE wallets SET balance = 25.00 WHERE id = $1`, [w]);

    const report = await runBackfillOn(q);
    expect(report.unmappedEntries).toBe(1);
    expect(report.unmappedTypes).toContain("legacy_mystery");
  });

  it("replays a wallet whose history sums exactly to zero movement", async () => {
    const w = await seedWallet("0.00");
    await client.exec(`DROP TRIGGER IF EXISTS transactions_post_to_ledger ON transactions`);
    await moneyRow({ type: "funding", to: w, amount: "500.00", before: "0.00", after: "500.00" });
    await moneyRow({ type: "bank_transfer", amount: "500.00", from: w, before: "500.00", after: "0.00" });
    const { seen, posted } = await replayRecordedTransactions(q);
    expect(seen).toBe(2);
    expect(posted).toBe(2);
    expect(await accountBalance(`liability:wallet:${w}`)).toBe(0);
    expect(await trialBalanceMinor(q)).toBe(0);
  });
});


// ═══════════════════════════════════════════════════════════════════════════════
/**
 * Reconciliation must FIND things, not just report "ok".
 *
 * The reconciliation this replaces compared counts, filtered on the wrong provider and
 * hardcoded its amount columns to zero — so it reported ok every night while a ₦5,000
 * continuity break sat open. Each case below plants a specific, known discrepancy and
 * asserts that the checker names it. A reconciliation that cannot fail a planted fault is
 * decoration.
 */
describe("reconciliation detects each discrepancy class", () => {
  it("reports a clean book as balanced", async () => {
    const w = await seedWallet("0.00");
    await moneyRow({ type: "funding", to: w, amount: "1000.00", before: "0.00", after: "1000.00" });
    await moneyRow({ type: "airtime", amount: "250.00", from: w, before: "1000.00", after: "750.00" });
    await client.query(`UPDATE wallets SET balance = 750.00 WHERE id = $1`, [w]);

    const v = await verifyLedger(q);
    expect(v.trialBalanceMinor).toBe(0);
    expect(v.cacheDisagreements).toHaveLength(0);
    expect(v.walletDisagreements).toHaveLength(0);
    expect(v.negativeCustomerBalances).toHaveLength(0);
    expect(v.internalClearingMinor).toBe(0);
    expect(v.balanced).toBe(true);
    expect(describeVerification(v)).toMatch(/^LEDGER OK/);
  });

  it("catches a wallet whose stored balance disagrees with the journal", async () => {
    const w = await seedWallet("0.00");
    await moneyRow({ type: "funding", to: w, amount: "1000.00", before: "0.00", after: "1000.00" });
    // Someone moves the stored balance without a ledger entry — the shape of the ₦5,000
    // CONTINUITY_BREAK: a balance that fell "with no row".
    await client.query(`UPDATE wallets SET balance = 950.00 WHERE id = $1`, [w]);

    const v = await verifyLedger(q);
    expect(v.balanced).toBe(false);
    expect(v.walletDisagreements).toHaveLength(1);
    expect(v.walletDisagreements[0]!.walletId).toBe(w);
    expect(v.walletDisagreements[0]!.storedMinor).toBe(95000);
    expect(v.walletDisagreements[0]!.derivedMinor).toBe(100000);
    expect(v.walletDisagreements[0]!.differenceMinor).toBe(-5000);
    expect(describeVerification(v)).toMatch(/LEDGER DISCREPANCY.*walletDrift=1/);
  });

  it("catches a corrupted balance cache by re-summing the journal", async () => {
    const w = await seedWallet("0.00");
    await moneyRow({ type: "funding", to: w, amount: "500.00", before: "0.00", after: "500.00" });
    await client.query(`UPDATE wallets SET balance = 500.00 WHERE id = $1`, [w]);
    expect((await verifyLedger(q)).balanced).toBe(true);

    // The cache is the one mutable table in the ledger, so it is the one that can lie.
    await client.query(
      `UPDATE ledger_account_balances SET balance_minor = 999999
         WHERE account_id = (SELECT id FROM ledger_accounts WHERE code = 'income:fees')`,
    );
    const drift = await cacheDisagreements(q);
    expect(drift).toHaveLength(1);
    expect(drift[0]!.code).toBe("income:fees");
    expect(drift[0]!.cachedMinor).toBe(999999);
    expect(drift[0]!.summedMinor).toBe(0);
    expect((await verifyLedger(q)).balanced).toBe(false);
  });

  it("catches a one-legged internal transfer", async () => {
    const a = await seedWallet("1000.00");
    const b = await seedWallet("0.00");
    // Only the sending leg is written — money left one customer and reached nobody.
    await moneyRow({ type: "transfer_out", amount: "500.00", from: a, to: b, before: "1000.00", after: "500.00" });

    const v = await verifyLedger(q);
    expect(v.internalClearingMinor).toBe(50000);
    expect(v.balanced).toBe(false);
    expect(describeVerification(v)).toMatch(/one-legged transfer/);

    // Posting the matching leg clears it.
    await moneyRow({ type: "transfer_in", amount: "500.00", from: a, to: b, before: "0.00", after: "500.00" });
    expect((await verifyLedger(q)).internalClearingMinor).toBe(0);
  });

  it("catches a negative derived customer balance", async () => {
    const w = await seedWallet("100.00");
    // A debit with no history behind it: the journal cannot explain the money.
    await moneyRow({ type: "airtime", amount: "150.00", from: w, before: "100.00", after: "-50.00" });

    const v = await verifyLedger(q);
    expect(v.negativeCustomerBalances).toHaveLength(1);
    expect(v.negativeCustomerBalances[0]!.code).toBe(`liability:wallet:${w}`);
    expect(v.negativeCustomerBalances[0]!.balanceMinor).toBe(-15000);
    expect(v.balanced).toBe(false);
    expect(describeVerification(v)).toMatch(/negativeCustomers=1/);
  });

  it("reports unexplained opening and suspense positions without calling them errors", async () => {
    const w = await seedWallet("0.00");
    await client.exec(`DROP TRIGGER IF EXISTS transactions_post_to_ledger ON transactions`);
    await moneyRow({ type: "legacy_mystery", amount: "75.00", from: w, before: "100.00", after: "25.00" });
    await client.query(`UPDATE wallets SET balance = 25.00 WHERE id = $1`, [w]);
    await runBackfillOn(q);

    const v = await verifyLedger(q);
    // Both are admissions, not corruption: the book still balances and the wallet agrees.
    expect(v.trialBalanceMinor).toBe(0);
    expect(v.walletDisagreements).toHaveLength(0);
    expect(v.suspenseMinor).not.toBe(0);
    expect(v.openingBalanceMinor).not.toBe(0);
    expect(v.balanced).toBe(true);
    expect(describeVerification(v)).toMatch(/unexplainedOpening|suspense/);
  });

  it("agrees with the journal for every wallet after a full backfill", async () => {
    // Several wallets, mixed history, mismatched stored balances — then reconcile.
    await client.exec(`DROP TRIGGER IF EXISTS transactions_post_to_ledger ON transactions`);
    const w1 = await seedWallet("0.00");
    const w2 = await seedWallet("0.00");
    const w3 = await seedWallet("0.00");
    await moneyRow({ type: "funding", to: w1, amount: "5000.00", before: "0.00", after: "5000.00" });
    await moneyRow({ type: "airtime", amount: "190.00", from: w1, before: "5000.00", after: "4810.00" });
    await moneyRow({ type: "transfer_out", amount: "500.00", from: w1, to: w2, before: "4810.00", after: "4310.00" });
    await moneyRow({ type: "transfer_in", amount: "500.00", from: w1, to: w2, before: "0.00", after: "500.00" });
    await moneyRow({ type: "credit", to: w3, amount: "10000.00", before: "0.00", after: "10000.00" });
    // Stored balances deliberately include an unexplained extra on w3.
    await client.query(`UPDATE wallets SET balance = 4310.00 WHERE id = $1`, [w1]);
    await client.query(`UPDATE wallets SET balance = 500.00 WHERE id = $1`, [w2]);
    await client.query(`UPDATE wallets SET balance = 12500.00 WHERE id = $1`, [w3]);

    const report = await runBackfillOn(q);
    expect(report.trialBalanceMinor).toBe(0);
    expect(report.walletsWithResidual.map((r) => r.walletId)).toEqual([w3]);

    const v = await verifyLedger(q);
    expect(v.trialBalanceMinor).toBe(0);
    expect(v.walletDisagreements).toHaveLength(0);
    expect(v.internalClearingMinor).toBe(0);
    expect(v.negativeCustomerBalances).toHaveLength(0);
    expect(v.balanced).toBe(true);
    /*
     * The unexplained ₦2,500 shows up as NEGATIVE equity, and that sign is the point.
     * `equity:opening_balance` has a credit normal side, so debiting it to hand a customer
     * money the records cannot source REDUCES equity — which is economically what
     * happened: we owe more without having received cash for it. A positive figure here
     * would mean the opposite (customers holding less than history says they should).
     */
    expect(v.openingBalanceMinor).toBe(-250000);
  });

  it("keeps agreeing after live postings continue on top of a backfilled book", async () => {
    await client.exec(`DROP TRIGGER IF EXISTS transactions_post_to_ledger ON transactions`);
    const w = await seedWallet("0.00");
    await moneyRow({ type: "funding", to: w, amount: "1000.00", before: "0.00", after: "1000.00" });
    await client.query(`UPDATE wallets SET balance = 3000.00 WHERE id = $1`, [w]);
    await runBackfillOn(q);
    expect((await verifyLedger(q)).balanced).toBe(true);

    // Reinstate the live trigger and keep trading.
    await applyLedger();
    let bal = 3000;
    for (const [type, delta] of [
      ["airtime", -190], ["funding", 5000], ["bank_transfer", -1000],
      ["reversal", 1000], ["card_funding", -2000], ["card_withdrawal", 1500],
    ] as Array<[string, number]>) {
      const before = bal;
      bal = Number((bal + delta).toFixed(2));
      await moneyRow({
        type,
        amount: Math.abs(delta).toFixed(2),
        from: delta < 0 ? w : null,
        to: delta > 0 ? w : null,
        before: before.toFixed(2),
        after: bal.toFixed(2),
      });
    }
    await client.query(`UPDATE wallets SET balance = $2::numeric WHERE id = $1`, [w, bal.toFixed(2)]);

    const v = await verifyLedger(q);
    expect(v.trialBalanceMinor).toBe(0);
    expect(await walletDisagreements(q)).toHaveLength(0);
    expect(v.balanced).toBe(true);
  });
});

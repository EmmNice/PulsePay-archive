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

const { storage } = await import("../storage");
const { CONSTRAINTS, addConstraintSql, createCreditMarkerIndexSql } = await import(
  "../migrate_wallet_integrity.js"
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
    wallet_transaction_reference uuid NOT NULL DEFAULT gen_random_uuid(),
    gateway_transaction_reference text,
    available_balance_before numeric(12,2),
    available_balance_after numeric(12,2),
    direction text
  );
`;

const WALLET_CONSTRAINT = "wallets_balance_is_a_sane_amount";
const TX_CONSTRAINT = "transactions_amount_is_positive";

beforeAll(async () => {
  await client.exec(BASE_DDL);
  for (const c of CONSTRAINTS.filter((x) => x.table === "wallets" || x.table === "transactions")) {
    await client.exec(addConstraintSql(c));
  }
  await client.exec(createCreditMarkerIndexSql());
});

beforeEach(async () => {
  await client.exec(`DELETE FROM transactions; DELETE FROM wallets;`);
});

async function seed(balance: string): Promise<number> {
  const r = await client.query<{ id: number }>(
    `INSERT INTO wallets (user_id, balance) VALUES ('u1', $1::numeric) RETURNING id`,
    [balance],
  );
  return r.rows[0]!.id;
}
async function balanceOf(id: number): Promise<string> {
  const r = await client.query<{ balance: string }>(`SELECT balance FROM wallets WHERE id = $1`, [id]);
  return r.rows[0]!.balance;
}
async function ledgerRows(id: number): Promise<number> {
  const r = await client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM transactions WHERE from_wallet_id = $1 OR to_wallet_id = $1`,
    [id],
  );
  return Number(r.rows[0]!.n);
}

async function guardedDebit(walletId: number, amountText: string): Promise<"ok" | "refused"> {
  const r = await client.query(
    `UPDATE wallets SET balance = balance - $2::numeric
      WHERE id = $1 AND balance >= $2::numeric AND $2::numeric > 0
      RETURNING balance`,
    [walletId, amountText],
  );
  return r.rows.length ? "ok" : "refused";
}

describe("the boundary is exact to the kobo", () => {
  it("spends the whole balance and lands on zero", async () => {
    const w = await seed("3000.00");
    await expect(guardedDebit(w, "3000.00")).resolves.toBe("ok");
    expect(await balanceOf(w)).toBe("0.00");
  });

  it("refuses one kobo more than the balance, and changes nothing", async () => {
    const w = await seed("3000.00");
    await expect(guardedDebit(w, "3000.01")).resolves.toBe("refused");
    expect(await balanceOf(w)).toBe("3000.00");
    expect(await ledgerRows(w)).toBe(0);
  });

  it("leaves exactly one kobo when one kobo is left", async () => {
    const w = await seed("3000.00");
    await guardedDebit(w, "2999.99");
    expect(await balanceOf(w)).toBe("0.01");
  });

  it("spends the smallest possible unit, then refuses it on an empty wallet", async () => {
    const w = await seed("0.01");
    await expect(guardedDebit(w, "0.01")).resolves.toBe("ok");
    expect(await balanceOf(w)).toBe("0.00");
    await expect(guardedDebit(w, "0.01")).resolves.toBe("refused");
  });

  it("does not drift on 0.1 + 0.2, because the column is numeric and not a float", async () => {
    const w = await seed("0.30");
    await guardedDebit(w, "0.10");
    await guardedDebit(w, "0.20");
    expect(await balanceOf(w)).toBe("0.00");
  });

  it("refuses a whole balance plus a fee, so the fee cannot be the thing that overdraws", async () => {
    const w = await seed("3000.00");
    await expect(guardedDebit(w, "3050.00")).resolves.toBe("refused");
    expect(await balanceOf(w)).toBe("3000.00");
  });
});

describe("layer 1 — debitWallet's own amount guard", () => {
  it.each([
    ["a negative amount", -500],
    ["zero", 0],
    ["NaN, which the original `amount <= 0` test let through", Number.NaN],
    ["Infinity, which `isNaN` also let through", Number.POSITIVE_INFINITY],
    ["-Infinity", Number.NEGATIVE_INFINITY],
  ])("refuses %s", async (_label, amount) => {
    const w = await seed("1000.00");
    await expect(storage.debitWallet(w, amount as number, "test")).rejects.toThrow(
      /greater than zero/i,
    );
    expect(await balanceOf(w)).toBe("1000.00");
    expect(await ledgerRows(w)).toBe(0);
  });

  it("states the arithmetic fact the guard exists for", () => {
    expect(Number.NaN <= 0).toBe(false);
    expect(Number.isNaN(Number.POSITIVE_INFINITY)).toBe(false);
  });
});

describe("layer 2 — the positivity predicate inside the debiting UPDATE", () => {
  it("refuses a negative amount that has bypassed every JavaScript check", async () => {
    const w = await seed("100.00");
    await expect(guardedDebit(w, "-500.00")).resolves.toBe("refused");
    expect(await balanceOf(w)).toBe("100.00");
  });

  it("proves the balance guard ALONE would have inflated the wallet", async () => {
    const w = await seed("100.00");
    const r = await client.query<{ balance: string }>(
      `UPDATE wallets SET balance = balance - $2::numeric
        WHERE id = $1 AND balance >= $2::numeric RETURNING balance`,
      [w, "-500.00"],
    );
    expect(r.rows[0]!.balance).toBe("600.00");
  });

  it("refuses NaN, which orders above every number in Postgres", async () => {
    const w = await seed("100.00");
    await expect(guardedDebit(w, "NaN")).resolves.toBe("refused");
    expect(await balanceOf(w)).toBe("100.00");
  });

  it("shows why the constraints must name NaN rather than rely on >= 0", async () => {
    const r = await client.query<{ a: boolean; b: boolean }>(
      `SELECT ('NaN'::numeric >= 0) AS a, (100::numeric >= 'NaN'::numeric) AS b`,
    );
    expect(r.rows[0]!.a).toBe(true);
    expect(r.rows[0]!.b).toBe(false);
  });
});

describe("layer 3 — the CHECK constraints, which cover the inline debit sites", () => {
  it("rejects a negative ledger amount, taking the balance change down with it", async () => {
    const w = await seed("100.00");
    await expect(
      (async () => {
        await client.exec("BEGIN");
        try {
          await client.query(
            `UPDATE wallets SET balance = balance - $2::numeric
              WHERE id = $1 AND balance >= $2::numeric`,
            [w, "-500.00"],
          );
          await client.query(
            `INSERT INTO transactions (from_wallet_id, amount, type, direction)
             VALUES ($1, $2::numeric, 'debit', 'DEBIT')`,
            [w, "-500.00"],
          );
          await client.exec("COMMIT");
        } catch (e) {
          await client.exec("ROLLBACK");
          throw e;
        }
      })(),
    ).rejects.toThrow(new RegExp(TX_CONSTRAINT));

    expect(await balanceOf(w)).toBe("100.00");
    expect(await ledgerRows(w)).toBe(0);
  });

  it.each([
    ["negative", "-1.00"],
    ["zero", "0.00"],
    ["NaN", "NaN"],
  ])("rejects a %s ledger amount outright", async (_label, amount) => {
    await expect(
      client.query(`INSERT INTO transactions (amount, type) VALUES ($1::numeric, 'debit')`, [amount]),
    ).rejects.toThrow(new RegExp(TX_CONSTRAINT));
  });

  it.each([
    ["a negative balance", "-1"],
    ["a NaN balance", "NaN"],
  ])("rejects %s written directly to a wallet", async (_label, value) => {
    const w = await seed("100.00");
    await expect(
      client.query(`UPDATE wallets SET balance = $2::numeric WHERE id = $1`, [w, value]),
    ).rejects.toThrow(new RegExp(WALLET_CONSTRAINT));
    expect(await balanceOf(w)).toBe("100.00");
  });

  it("keeps both constraints in the shared migration list, so a fresh database gets them", () => {
    const names = CONSTRAINTS.map((c) => c.name);
    expect(names).toContain(WALLET_CONSTRAINT);
    expect(names).toContain(TX_CONSTRAINT);
  });
});

describe("replay and partial failure", () => {
  it("credits a webhook reference once and refuses the redelivery", async () => {
    const w = await seed("0.00");
    const marker = "psb_ref:SESSION-1";
    const credit = async () => {
      await client.exec("BEGIN");
      try {
        await client.query(`UPDATE wallets SET balance = balance + 1000.00 WHERE id = $1`, [w]);
        await client.query(
          `INSERT INTO transactions (to_wallet_id, amount, type, note, direction)
           VALUES ($1, 1000.00, 'funding', $2, 'CREDIT')`,
          [w, marker],
        );
        await client.exec("COMMIT");
      } catch (e) {
        await client.exec("ROLLBACK");
        throw e;
      }
    };

    await credit();
    expect(await balanceOf(w)).toBe("1000.00");

    await expect(credit()).rejects.toThrow(/uniq_transactions_credit_marker/);
    expect(await balanceOf(w)).toBe("1000.00");
  });

  it("rolls a debit back entirely when the ledger write fails", async () => {
    const w = await seed("1000.00");
    await expect(
      (async () => {
        await client.exec("BEGIN");
        try {
          await client.query(
            `UPDATE wallets SET balance = balance - 400.00 WHERE id = $1 AND balance >= 400.00`,
            [w],
          );
          await client.query(
            `INSERT INTO transactions (from_wallet_id, amount, type) VALUES ($1, 400.00, NULL)`,
            [w],
          );
          await client.exec("COMMIT");
        } catch (e) {
          await client.exec("ROLLBACK");
          throw e;
        }
      })(),
    ).rejects.toThrow();

    expect(await balanceOf(w)).toBe("1000.00");
    expect(await ledgerRows(w)).toBe(0);
  });
});

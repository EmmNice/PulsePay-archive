import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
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

const { storage, TRANSACTION_PAGE_DEFAULT, TRANSACTION_PAGE_MAX } = await import("../storage");

const MY_WALLET = 1;
const OTHER_WALLET = 2;

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE transactions (
      id serial PRIMARY KEY,
      wallet_transaction_reference uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
      gateway_transaction_reference text,
      from_wallet_id integer,
      to_wallet_id integer,
      amount numeric(10,2) NOT NULL,
      available_balance_before numeric(12,2),
      available_balance_after numeric(12,2),
      type text NOT NULL,
      direction text,
      status text NOT NULL DEFAULT 'completed',
      note text,
      created_at timestamp DEFAULT now(),
      assigned_admin_id text,
      transfer_note text,
      bill_provider text,
      reconciliation_status         text,
      last_requery_at               timestamp,
      requery_attempts              integer NOT NULL DEFAULT 0,
      provider_status               text,
      reconciliation_note           text,
      meter_token                   text,
      meter_token_at                timestamp
    );
  `);
});

afterAll(async () => {
  await client.close();
});

async function seed(count: number, base = new Date("2026-01-01T00:00:00Z")) {
  const values: string[] = [];
  for (let i = 0; i < count; i++) {
    const at = new Date(base.getTime() + i * 1000).toISOString();
    values.push(`(${MY_WALLET}, NULL, '100.00', 'funding', 'credit', 'completed', 'tx-${i}', '${at}')`);
  }
  await client.exec(`
    INSERT INTO transactions
      (from_wallet_id, to_wallet_id, amount, type, direction, status, note, created_at)
    VALUES ${values.join(",")};
  `);
}

beforeEach(async () => {
  await client.exec(`DELETE FROM transactions;`);
});

describe("a read is always bounded", () => {
  it("returns at most the default page when no limit is asked for", async () => {
    await seed(TRANSACTION_PAGE_DEFAULT + 40);
    const rows = await storage.getTransactions(MY_WALLET);
    expect(rows).toHaveLength(TRANSACTION_PAGE_DEFAULT);
  });

  it("caps an oversized limit rather than honouring it", async () => {
    await seed(TRANSACTION_PAGE_MAX + 50);
    const rows = await storage.getTransactions(MY_WALLET, { limit: 999_999 });
    expect(rows).toHaveLength(TRANSACTION_PAGE_MAX);
  });

  it("refuses a zero or negative limit instead of returning nothing", async () => {
    await seed(5);
    expect(await storage.getTransactions(MY_WALLET, { limit: 0 })).toHaveLength(1);
    expect(await storage.getTransactions(MY_WALLET, { limit: -10 })).toHaveLength(1);
  });

  it("returns newest first", async () => {
    await seed(5);
    const rows = await storage.getTransactions(MY_WALLET, { limit: 5 });
    expect(rows.map((r) => r.note)).toEqual(["tx-4", "tx-3", "tx-2", "tx-1", "tx-0"]);
  });
});

describe("keyset paging is complete and non-repeating", () => {
  it("walks the whole ledger exactly once", async () => {
    await seed(25);
    const seen: string[] = [];
    let cursor: { createdAt: Date; id: number } | undefined;

    for (let page = 0; page < 10; page++) {
      const rows = await storage.getTransactions(MY_WALLET, { limit: 10, before: cursor });
      if (rows.length === 0) break;
      seen.push(...rows.map((r) => r.note!));
      const last = rows[rows.length - 1];
      cursor = { createdAt: new Date(last.createdAt!), id: last.id };
      if (rows.length < 10) break;
    }

    expect(seen).toHaveLength(25);
    expect(new Set(seen).size).toBe(25);
    expect(seen[0]).toBe("tx-24");
    expect(seen[24]).toBe("tx-0");
  });

  it("breaks ties on id, so rows sharing a timestamp are neither lost nor repeated", async () => {
    const at = "2026-02-01T12:00:00.000Z";
    await client.exec(`
      INSERT INTO transactions (from_wallet_id, amount, type, direction, status, note, created_at)
      VALUES (${MY_WALLET}, '1.00', 'transfer', 'debit', 'completed', 'same-a', '${at}'),
             (${MY_WALLET}, '2.00', 'transfer', 'debit', 'completed', 'same-b', '${at}'),
             (${MY_WALLET}, '3.00', 'transfer', 'debit', 'completed', 'same-c', '${at}');
    `);

    const seen: string[] = [];
    let cursor: { createdAt: Date; id: number } | undefined;
    for (let i = 0; i < 5; i++) {
      const rows = await storage.getTransactions(MY_WALLET, { limit: 1, before: cursor });
      if (rows.length === 0) break;
      seen.push(rows[0].note!);
      cursor = { createdAt: new Date(rows[0].createdAt!), id: rows[0].id };
    }

    expect(seen.sort()).toEqual(["same-a", "same-b", "same-c"]);
  });

  it("is stable when a new transaction arrives mid-paging", async () => {
    await seed(10);
    const first = await storage.getTransactions(MY_WALLET, { limit: 5 });
    const cursor = {
      createdAt: new Date(first[first.length - 1].createdAt!),
      id: first[first.length - 1].id,
    };

    await client.exec(`
      INSERT INTO transactions (to_wallet_id, amount, type, direction, status, note, created_at)
      VALUES (${MY_WALLET}, '500.00', 'funding', 'credit', 'completed', 'brand-new', now());
    `);

    const second = await storage.getTransactions(MY_WALLET, { limit: 5, before: cursor });

    expect(second.map((r) => r.note)).toEqual(["tx-4", "tx-3", "tx-2", "tx-1", "tx-0"]);
    expect(second.map((r) => r.note)).not.toContain("brand-new");
    const overlap = first.filter((f) => second.some((s) => s.id === f.id));
    expect(overlap).toEqual([]);
  });

  it("ignores a cursor without breaking when the ledger is empty", async () => {
    const rows = await storage.getTransactions(MY_WALLET, {
      limit: 10,
      before: { createdAt: new Date(), id: 999 },
    });
    expect(rows).toEqual([]);
  });
});

describe("paging does not widen what a customer can see", () => {
  it("still scopes to the customer's own wallet", async () => {
    await seed(3);
    await client.exec(`
      INSERT INTO transactions (from_wallet_id, amount, type, direction, status, note, created_at)
      VALUES (${OTHER_WALLET}, '999.00', 'transfer', 'debit', 'completed', 'not-mine', now());
    `);

    const rows = await storage.getTransactions(MY_WALLET, { limit: TRANSACTION_PAGE_MAX });
    expect(rows.map((r) => r.note)).not.toContain("not-mine");
    expect(rows).toHaveLength(3);
  });

  it("preserves the transfer-leg exclusions that the statement scope enforces", async () => {
    await client.exec(`
      INSERT INTO transactions (from_wallet_id, to_wallet_id, amount, type, direction, status, note, created_at)
      VALUES (${MY_WALLET}, ${OTHER_WALLET}, '10.00', 'transfer_in', 'credit', 'completed', 'excluded-from-leg', now()),
             (${OTHER_WALLET}, ${MY_WALLET}, '10.00', 'transfer_out', 'debit', 'completed', 'excluded-to-leg', now()),
             (${MY_WALLET}, ${OTHER_WALLET}, '10.00', 'transfer',    'debit', 'completed', 'kept', now());
    `);

    const notes = (await storage.getTransactions(MY_WALLET, { limit: 50 })).map((r) => r.note);
    expect(notes).toContain("kept");
    expect(notes).not.toContain("excluded-from-leg");
    expect(notes).not.toContain("excluded-to-leg");
  });
});

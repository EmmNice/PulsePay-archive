/**
 * Statement of Account tests.
 *
 * Two separable concerns, tested separately:
 *
 *   assembleStatement — the arithmetic and provenance. This is where a statement
 *   can be wrong in a way that matters, so it is tested against real Postgres with
 *   real rows. The important assertions are that balances come from the recorded
 *   snapshots and that a missing snapshot is reported as missing rather than
 *   replaced with a computed figure.
 *
 *   renderStatementPdf — that a valid PDF actually comes out. Deliberately checked
 *   by inspecting the bytes, because "the endpoint returned 200" is exactly the
 *   evidence that lets a broken or empty document ship.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { Writable } from "node:stream";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../db", () => ({
  get db() { return testDb; },
  pool: {},
}));

const { assembleStatement, renderStatementPdf } = await import("../statements");

const USER = "cust-1";
const WALLET = 1;

/** Collect a stream into a Buffer so the PDF bytes can be inspected. */
function collect(): { stream: Writable; done: Promise<Buffer> } {
  const chunks: Buffer[] = [];
  let resolve!: (b: Buffer) => void;
  const done = new Promise<Buffer>((r) => { resolve = r; });
  const stream = new Writable({
    write(chunk, _enc, cb) { chunks.push(Buffer.from(chunk)); cb(); },
    final(cb) { resolve(Buffer.concat(chunks)); cb(); },
  });
  return { stream, done };
}

beforeAll(async () => {
  // Only the columns the statement reads. A full schema copy would rot against
  // the real one without testing anything extra.
  await client.exec(`
    CREATE TABLE users (
      id text PRIMARY KEY, email text, first_name text, last_name text, middle_name text,
      phone text, address text, profile_image_url text, password_hash text,
      -- The statement prints the account class in its metadata block, so
      -- assembleStatement selects it and Drizzle names it in the SQL.
      account_type text DEFAULT 'INDIVIDUAL',
      created_at timestamp DEFAULT now(), updated_at timestamp DEFAULT now()
    );
    CREATE TABLE wallets (
      id serial PRIMARY KEY, user_id text NOT NULL,
      balance numeric(10,2) NOT NULL DEFAULT 0, currency text DEFAULT 'NGN',
      created_at timestamp DEFAULT now()
    );
    CREATE TABLE virtual_accounts (
      id serial PRIMARY KEY, user_id text NOT NULL, account_reference text,
      account_name text, account_number text, bank_name text, bank_code text,
      all_accounts text, contract_code text, created_at timestamp DEFAULT now()
    );
    CREATE TABLE transactions (
      id serial PRIMARY KEY,
      wallet_transaction_reference uuid NOT NULL DEFAULT gen_random_uuid(),
      gateway_transaction_reference text,
      from_wallet_id integer, to_wallet_id integer,
      amount numeric(10,2) NOT NULL,
      available_balance_before numeric(12,2),
      available_balance_after numeric(12,2),
      type text NOT NULL, direction text,
      status text NOT NULL DEFAULT 'completed', note text,
      created_at timestamp DEFAULT now(),
      assigned_admin_id text, transfer_note text
    );
    CREATE TABLE platform_revenue (
      id serial PRIMARY KEY, type text NOT NULL, amount numeric(12,2) NOT NULL,
      wholesale_cost numeric(12,2), net_margin numeric(12,2),
      reference_id text, description text, created_at timestamp DEFAULT now()
    );
  `);
});

beforeEach(async () => {
  await client.exec(`
    DELETE FROM transactions; DELETE FROM platform_revenue;
    DELETE FROM virtual_accounts; DELETE FROM wallets; DELETE FROM users;
    INSERT INTO users (id, email, first_name, last_name, phone, address)
      VALUES ('${USER}', 'ada@example.com', 'Ada', 'Obi', '08010000000', '12 Marina Road, Lagos Island, Lagos, Nigeria');
    INSERT INTO wallets (id, user_id, balance) VALUES (${WALLET}, '${USER}', 7500.00);
    SELECT setval('wallets_id_seq', ${WALLET});
    INSERT INTO virtual_accounts (user_id, account_number, bank_name, account_name)
      VALUES ('${USER}', '1234567890', '9 Payment Service Bank', 'Ada Obi');
  `);
});

afterAll(async () => {
  await client.close();
});

const FROM = new Date("2026-07-01T00:00:00Z");
const TO = new Date("2026-07-31T23:59:59Z");

async function seedPeriod() {
  await client.exec(`
    INSERT INTO transactions
      (from_wallet_id, to_wallet_id, amount, available_balance_before, available_balance_after,
       type, direction, status, note, created_at, gateway_transaction_reference)
    VALUES
      (NULL, ${WALLET}, 10000.00, 0.00,     10000.00, 'funding',       'CREDIT', 'completed', 'Inflow from GTBank',        '2026-07-03T10:00:00Z', NULL),
      (${WALLET}, NULL, 2050.00,  10000.00, 7950.00,  'bank_transfer', 'DEBIT',  'completed', 'Bank transfer to Bola A.',  '2026-07-10T12:00:00Z', 'PP-XFER-42'),
      (${WALLET}, NULL, 450.00,   7950.00,  7500.00,  'airtime',       'DEBIT',  'completed', 'Airtime 08012345678',       '2026-07-18T09:30:00Z', NULL);
    INSERT INTO platform_revenue (type, amount, reference_id, description, created_at)
      VALUES ('transfer_margin', 50.00, '42', 'Transfer fee', '2026-07-10T12:00:00Z');
  `);
}

describe("balances come from the ledger, not from arithmetic on the page", () => {
  it("reads the opening balance from the first row's recorded snapshot", async () => {
    await seedPeriod();
    const s = await assembleStatement({ userId: USER, from: FROM, to: TO });
    expect(s.openingBalance).toBe(0);
    expect(s.closingBalance).toBe(7500);
    expect(s.balancesUnavailable).toBe(false);
  });

  it("carries the opening balance forward from before the period when it has no rows", async () => {
    await client.exec(`
      INSERT INTO transactions (from_wallet_id, to_wallet_id, amount, available_balance_before,
        available_balance_after, type, direction, status, created_at)
      VALUES (NULL, ${WALLET}, 5000.00, 0.00, 5000.00, 'funding', 'CREDIT', 'completed', '2026-06-20T10:00:00Z');
    `);
    const s = await assembleStatement({ userId: USER, from: FROM, to: TO });
    expect(s.rows).toHaveLength(0);
    // Still a recorded figure — the closing snapshot of the last movement before
    // the period — not a number derived by summing anything.
    expect(s.openingBalance).toBe(5000);
    expect(s.closingBalance).toBe(5000);
  });

  it("reports zero only when there genuinely was no prior activity", async () => {
    const s = await assembleStatement({ userId: USER, from: FROM, to: TO });
    expect(s.openingBalance).toBe(0);
    expect(s.balancesUnavailable).toBe(false);
  });

  it("declares balances unavailable rather than inventing them", async () => {
    // Rows predating the snapshot columns. A statement that quietly computes a
    // balance here looks authoritative and may not reconcile, which is the worst
    // possible failure for this document.
    await client.exec(`
      INSERT INTO transactions (from_wallet_id, to_wallet_id, amount, type, direction, status, created_at)
      VALUES (${WALLET}, NULL, 1000.00, 'airtime', 'DEBIT', 'completed', '2026-07-05T10:00:00Z');
    `);
    const s = await assembleStatement({ userId: USER, from: FROM, to: TO });
    expect(s.openingBalance).toBeNull();
    expect(s.closingBalance).toBeNull();
    expect(s.balancesUnavailable).toBe(true);
    // The transactions themselves are still complete and reported.
    expect(s.rows).toHaveLength(1);
    expect(s.rows[0]!.balance).toBeNull();
  });
});

describe("the movement columns", () => {
  it("splits debits and credits and totals them", async () => {
    await seedPeriod();
    const s = await assembleStatement({ userId: USER, from: FROM, to: TO });
    expect(s.totals.credits).toBe(10000);
    expect(s.totals.debits).toBe(2500);
    expect(s.totals.count).toBe(3);

    const credit = s.rows.find((r) => r.credit !== null)!;
    expect(credit.debit).toBeNull();
    expect(credit.credit).toBe(10000);
  });

  it("attaches a fee only where one is genuinely recorded", async () => {
    await seedPeriod();
    const s = await assembleStatement({ userId: USER, from: FROM, to: TO });

    const transfer = s.rows.find((r) => r.providerReference === "PP-XFER-42")!;
    expect(transfer.fee).toBe(50);
    // An empty cell means "no fee recorded against this row", which is not the
    // same claim as zero.
    expect(s.rows.find((r) => r.description.startsWith("Airtime"))!.fee).toBeNull();
    expect(s.totals.fees).toBe(50);
  });

  it("excludes another customer's transactions", async () => {
    await seedPeriod();
    await client.exec(`
      INSERT INTO wallets (id, user_id, balance) VALUES (99, 'someone-else', 100.00);
      INSERT INTO transactions (from_wallet_id, to_wallet_id, amount, type, direction, status, created_at)
      VALUES (99, NULL, 999.00, 'airtime', 'DEBIT', 'completed', '2026-07-12T10:00:00Z');
    `);
    const s = await assembleStatement({ userId: USER, from: FROM, to: TO });
    expect(s.rows.some((r) => r.debit === 999)).toBe(false);
    expect(s.totals.count).toBe(3);
  });

  it("excludes transactions outside the period", async () => {
    await seedPeriod();
    await client.exec(`
      INSERT INTO transactions (from_wallet_id, to_wallet_id, amount, type, direction, status, created_at)
      VALUES (${WALLET}, NULL, 777.00, 'airtime', 'DEBIT', 'completed', '2026-08-04T10:00:00Z');
    `);
    const s = await assembleStatement({ userId: USER, from: FROM, to: TO });
    expect(s.rows.some((r) => r.debit === 777)).toBe(false);
  });

  it("orders rows oldest first, as a statement reads", async () => {
    await seedPeriod();
    const s = await assembleStatement({ userId: USER, from: FROM, to: TO });
    const dates = s.rows.map((r) => new Date(r.date!).getTime());
    expect([...dates].sort((a, b) => a - b)).toEqual(dates);
  });

  it("does not print internal idempotency markers as descriptions", async () => {
    // `note` doubles as the credit-once marker for inbound funding, so without
    // this a customer's statement reads "card_ref:PP-CARD-9".
    await client.exec(`
      INSERT INTO transactions (from_wallet_id, to_wallet_id, amount, available_balance_before,
        available_balance_after, type, direction, status, note, created_at)
      VALUES (NULL, ${WALLET}, 3000.00, 0.00, 3000.00, 'card_funding', 'CREDIT', 'completed',
              'card_ref:PP-CARD-9', '2026-07-06T10:00:00Z');
    `);
    const s = await assembleStatement({ userId: USER, from: FROM, to: TO });
    expect(s.rows[0]!.description).toBe("Card funding");
  });

  it("presents raw ledger statuses in customer language", async () => {
    await client.exec(`
      INSERT INTO transactions (from_wallet_id, to_wallet_id, amount, available_balance_before,
        available_balance_after, type, direction, status, created_at)
      VALUES (${WALLET}, NULL, 500.00, 1000.00, 500.00, 'airtime', 'DEBIT', 'processing', '2026-07-07T10:00:00Z');
    `);
    const s = await assembleStatement({ userId: USER, from: FROM, to: TO });
    expect(s.rows[0]!.status).toBe("Pending");
  });
});

describe("the customer and account block uses real data", () => {
  it("carries the registered name, address and account number", async () => {
    await seedPeriod();
    const s = await assembleStatement({ userId: USER, from: FROM, to: TO });
    expect(s.customer.name).toBe("Ada Obi");
    expect(s.customer.address).toContain("Marina Road");
    expect(s.account.accountNumber).toBe("1234567890");
    expect(s.account.bankName).toBe("9 Payment Service Bank");
    expect(s.account.currency).toBe("NGN");
  });

  it("says the address is missing rather than leaving a blank line", async () => {
    await client.exec(`UPDATE users SET address = NULL WHERE id = '${USER}'`);
    const s = await assembleStatement({ userId: USER, from: FROM, to: TO });
    expect(s.customer.address).toBeNull();
  });
});

describe("rendering produces a real PDF", () => {
  it("writes a valid, non-trivial PDF document", async () => {
    await seedPeriod();
    const s = await assembleStatement({ userId: USER, from: FROM, to: TO });
    const { stream, done } = collect();
    renderStatementPdf(s, stream);
    const pdf = await done;

    // Header and trailer: proves a complete document was written, not a truncated
    // stream that a browser would refuse to open.
    expect(pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    expect(pdf.subarray(-1024).toString("latin1")).toContain("%%EOF");
    // A statement with three transactions, a masthead and a summary block is
    // several kilobytes. A near-empty PDF still has a valid header, so size is
    // the assertion that catches "rendered nothing".
    expect(pdf.length).toBeGreaterThan(3_000);
  });

  it("renders an empty period without failing", async () => {
    const s = await assembleStatement({ userId: USER, from: FROM, to: TO });
    const { stream, done } = collect();
    renderStatementPdf(s, stream);
    const pdf = await done;
    expect(pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    expect(pdf.length).toBeGreaterThan(1_000);
  });

  it("paginates a long statement instead of overflowing one page", async () => {
    const values = Array.from({ length: 120 }, (_, i) =>
      `(${WALLET}, NULL, 100.00, ${1000 + i}.00, ${999 + i}.00, 'airtime', 'DEBIT', 'completed', 'Airtime ${i}', '2026-07-${String((i % 28) + 1).padStart(2, "0")}T10:00:00Z')`,
    ).join(",");
    await client.exec(`
      INSERT INTO transactions (from_wallet_id, to_wallet_id, amount, available_balance_before,
        available_balance_after, type, direction, status, note, created_at)
      VALUES ${values};
    `);
    const s = await assembleStatement({ userId: USER, from: FROM, to: TO });
    expect(s.rows).toHaveLength(120);

    const { stream, done } = collect();
    renderStatementPdf(s, stream);
    const pdf = await done;
    // Each page object appears in the document; more than one proves the row loop
    // broke the page rather than drawing off the bottom edge.
    const pageCount = (pdf.toString("latin1").match(/\/Type\s*\/Page[^s]/g) ?? []).length;
    expect(pageCount).toBeGreaterThan(1);
  });
});

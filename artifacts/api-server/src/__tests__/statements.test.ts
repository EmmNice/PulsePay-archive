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
  await client.exec(`
    CREATE TABLE users (
      id text PRIMARY KEY, email text, first_name text, last_name text, middle_name text,
      phone text, address text, profile_image_url text, password_hash text,
      -- The statement prints the account class in its metadata block, so
      -- assembleStatement selects it and Drizzle names it in the SQL.
      account_type text DEFAULT 'INDIVIDUAL',
      created_at timestamp DEFAULT now(), updated_at timestamp DEFAULT now(),
      postal_code                   varchar,
      -- Post No Debit: the statement prints the effective available balance as 0 while it is on.
      pnd_restricted_at             timestamp
    );
    CREATE TABLE wallets (
      id serial PRIMARY KEY, user_id text NOT NULL,
      balance numeric(10,2) NOT NULL DEFAULT 0, currency text DEFAULT 'NGN',
      created_at timestamp DEFAULT now()
    );
    CREATE TABLE virtual_accounts (
      id serial PRIMARY KEY, user_id text NOT NULL, account_reference text,
      account_name text, account_number text, bank_name text, bank_code text,
      all_accounts text, contract_code text,
      -- Mirrors the model: which integration opened the account, and whether the row is
      -- live. The statement query filters on both, so a legacy or retired account cannot
      -- be printed on an official document. Default 'legacy' matches production and
      -- fails closed.
      provider text NOT NULL DEFAULT 'legacy',
      provider_tier text,
      provider_tier_checked_at timestamp,
      provider_upgrade_requested_tier text,
      provider_upgrade_requested_at timestamp,
      is_active boolean NOT NULL DEFAULT true,
      created_at timestamp DEFAULT now()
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
      assigned_admin_id text, transfer_note text,
      bill_provider text,
      reconciliation_status         text,
      last_requery_at               timestamp,
      requery_attempts              integer NOT NULL DEFAULT 0,
      provider_status               text,
      reconciliation_note           text,
      meter_token                   text,
      meter_token_at                timestamp
    );
    CREATE TABLE platform_revenue (
      id serial PRIMARY KEY, type text NOT NULL, amount numeric(12,2) NOT NULL,
      wholesale_cost numeric(12,2), net_margin numeric(12,2),
      reference_id text, description text, created_at timestamp DEFAULT now()
    );
    -- Read only to name the other party on a transfer line, which is why just the
    -- recipient's name and bank appear here. The counterparty's account number is
    -- deliberately absent: nothing in the statement path may select it.
    CREATE TABLE bank_transfers (
      id serial PRIMARY KEY, user_id text NOT NULL, wallet_id integer NOT NULL,
      amount numeric(10,2) NOT NULL,
      recipient_bank_name text NOT NULL, recipient_account_name text NOT NULL,
      recipient_bank_code text NOT NULL DEFAULT '000',
      recipient_account_number text NOT NULL DEFAULT '0000000000',
      public_reference text,
      status text NOT NULL DEFAULT 'completed', created_at timestamp DEFAULT now()
    );
  `);
});

beforeEach(async () => {
  await client.exec(`
    DELETE FROM transactions; DELETE FROM platform_revenue; DELETE FROM bank_transfers;
    DELETE FROM virtual_accounts; DELETE FROM wallets; DELETE FROM users;
    INSERT INTO users (id, email, first_name, last_name, phone, address)
      VALUES ('${USER}', 'ada@example.com', 'Ada', 'Obi', '08010000000', '12 Marina Road, Lagos Island, Lagos, Nigeria');
    INSERT INTO wallets (id, user_id, balance) VALUES (${WALLET}, '${USER}', 7500.00);
    SELECT setval('wallets_id_seq', ${WALLET});
    INSERT INTO virtual_accounts (user_id, account_number, bank_name, account_name, provider, is_active)
      VALUES ('${USER}', '1234567890', '9 Payment Service Bank', 'Ada Obi', 'psb', true);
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
    expect(s.openingBalance).toBe(5000);
    expect(s.closingBalance).toBe(5000);
  });

  it("reports zero only when there genuinely was no prior activity", async () => {
    const s = await assembleStatement({ userId: USER, from: FROM, to: TO });
    expect(s.openingBalance).toBe(0);
    expect(s.balancesUnavailable).toBe(false);
  });

  it("declares balances unavailable rather than inventing them", async () => {
    await client.exec(`
      INSERT INTO transactions (from_wallet_id, to_wallet_id, amount, type, direction, status, created_at)
      VALUES (${WALLET}, NULL, 1000.00, 'airtime', 'DEBIT', 'completed', '2026-07-05T10:00:00Z');
    `);
    const s = await assembleStatement({ userId: USER, from: FROM, to: TO });
    expect(s.openingBalance).toBeNull();
    expect(s.closingBalance).toBeNull();
    expect(s.balancesUnavailable).toBe(true);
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

  it("lists a failed purchase but does not count money that never moved", async () => {
    await client.exec(`
      INSERT INTO transactions (from_wallet_id, to_wallet_id, amount, available_balance_before,
        available_balance_after, type, direction, status, created_at)
      VALUES (${WALLET}, NULL, 300.00, 2000.00, 1700.00, 'airtime', 'DEBIT', 'completed', '2026-07-03T10:00:00Z'),
             (${WALLET}, NULL, 500.00, 1700.00, 1700.00, 'data',    'DEBIT', 'failed',    '2026-07-04T10:00:00Z'),
             (${WALLET}, NULL, 200.00, NULL,    NULL,    'airtime', 'DEBIT', 'reversed',  '2026-07-05T10:00:00Z');
    `);
    const s = await assembleStatement({ userId: USER, from: FROM, to: TO });
    expect(s.rows).toHaveLength(3);
    expect(s.totals.debits).toBe(300);
    expect(s.rows.map((r) => r.status)).toEqual(["Successful", "Failed", "Reversed"]);
  });

  it("counts a pending purchase, because the wallet was debited", async () => {
    await client.exec(`
      INSERT INTO transactions (from_wallet_id, to_wallet_id, amount, available_balance_before,
        available_balance_after, type, direction, status, created_at)
      VALUES (${WALLET}, NULL, 100.00, 1000.00, 900.00, 'airtime', 'DEBIT', 'processing', '2026-07-06T10:00:00Z');
    `);
    const s = await assembleStatement({ userId: USER, from: FROM, to: TO });
    expect(s.totals.debits).toBe(100);
  });

  it("attaches a fee only where one is genuinely recorded", async () => {
    await seedPeriod();
    const s = await assembleStatement({ userId: USER, from: FROM, to: TO });

    const transfer = s.rows.find((r) => r.description.startsWith("Bank transfer"))!;
    expect(transfer.providerReference).toBeNull();
    expect(transfer.fee).toBe(50);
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

describe("a transfer names the other party", () => {
  const OTHER_USER = "cust-2";
  const OTHER_WALLET = 9;

  async function seedSecondCustomer() {
    await client.exec(`
      INSERT INTO users (id, email, first_name, last_name, phone, address)
        VALUES ('${OTHER_USER}', 'bola@example.com', 'Bola', 'Adeyemi', '08020000000', '3 Awolowo Road, Ikoyi');
      INSERT INTO wallets (id, user_id, balance) VALUES (${OTHER_WALLET}, '${OTHER_USER}', 100.00);
    `);
  }

  it("names an external recipient from the customer's own bank transfer record", async () => {
    await client.exec(`
      INSERT INTO bank_transfers (id, user_id, wallet_id, amount, recipient_bank_name,
        recipient_account_name, recipient_account_number, public_reference)
      VALUES (77, '${USER}', ${WALLET}, 5000.00, 'GTBank', 'CHIDI NWANKWO', '0123456789',
              'PPY632PPXOMZKD');
      INSERT INTO transactions (from_wallet_id, to_wallet_id, amount, available_balance_before,
        available_balance_after, type, direction, status, note, created_at, gateway_transaction_reference)
      VALUES (${WALLET}, NULL, 5000.00, 10000.00, 5000.00, 'bank_transfer', 'DEBIT', 'completed',
              NULL, '2026-07-09T10:00:00Z', 'PP-XFER-77');
    `);
    const s = await assembleStatement({ userId: USER, from: FROM, to: TO });
    expect(s.rows[0]!.description).toBe("Transfer to CHIDI NWANKWO · GTBank");
    expect(s.rows[0]!.reference).toBe("PPY632PPXOMZKD");
    expect(s.rows[0]!.providerReference).toBeNull();
  });

  it("replaces the 'Transfer to user' placeholder with the internal recipient's name", async () => {
    await seedSecondCustomer();
    await client.exec(`
      INSERT INTO transactions (from_wallet_id, to_wallet_id, amount, available_balance_before,
        available_balance_after, type, direction, status, note, created_at)
      VALUES (${WALLET}, ${OTHER_WALLET}, 1000.00, 10000.00, 9000.00, 'transfer_out', 'DEBIT',
              'completed', 'Transfer to user', '2026-07-11T10:00:00Z');
    `);
    const s = await assembleStatement({ userId: USER, from: FROM, to: TO });
    expect(s.rows[0]!.description).toBe("Transfer to Bola Adeyemi");
  });

  it("says 'Transfer from' when the money arrived", async () => {
    await seedSecondCustomer();
    await client.exec(`
      INSERT INTO transactions (from_wallet_id, to_wallet_id, amount, available_balance_before,
        available_balance_after, type, direction, status, note, created_at)
      VALUES (${OTHER_WALLET}, ${WALLET}, 1000.00, 0.00, 1000.00, 'transfer_in', 'CREDIT',
              'completed', 'Transfer to user', '2026-07-12T10:00:00Z');
    `);
    const s = await assembleStatement({ userId: USER, from: FROM, to: TO });
    expect(s.rows[0]!.description).toBe("Transfer from Bola Adeyemi");
  });

  it("keeps a real note and appends the name, rather than overwriting it", async () => {
    await seedSecondCustomer();
    await client.exec(`
      INSERT INTO transactions (from_wallet_id, to_wallet_id, amount, available_balance_before,
        available_balance_after, type, direction, status, note, created_at)
      VALUES (${WALLET}, ${OTHER_WALLET}, 1000.00, 10000.00, 9000.00, 'transfer_out', 'DEBIT',
              'completed', 'rent for August', '2026-07-13T10:00:00Z');
    `);
    const s = await assembleStatement({ userId: USER, from: FROM, to: TO });
    expect(s.rows[0]!.description).toBe("rent for August — Bola Adeyemi");
  });

  it("never prints another customer's account number, phone or email", async () => {
    await seedSecondCustomer();
    await client.exec(`
      INSERT INTO bank_transfers (id, user_id, wallet_id, amount, recipient_bank_name,
        recipient_account_name, recipient_account_number)
      VALUES (78, '${USER}', ${WALLET}, 5000.00, 'GTBank', 'CHIDI NWANKWO', '0123456789');
      INSERT INTO transactions (from_wallet_id, to_wallet_id, amount, available_balance_before,
        available_balance_after, type, direction, status, note, created_at, gateway_transaction_reference)
      VALUES (${WALLET}, NULL, 5000.00, 10000.00, 5000.00, 'bank_transfer', 'DEBIT', 'completed',
              NULL, '2026-07-14T10:00:00Z', 'PP-XFER-78'),
             (${WALLET}, ${OTHER_WALLET}, 1000.00, 5000.00, 4000.00, 'transfer_out', 'DEBIT',
              'completed', NULL, '2026-07-15T10:00:00Z', NULL);
    `);
    const s = await assembleStatement({ userId: USER, from: FROM, to: TO });
    const printed = JSON.stringify(s.rows);
    expect(printed).toContain("CHIDI NWANKWO");
    expect(printed).toContain("Bola Adeyemi");
    expect(printed).not.toContain("0123456789");
    expect(printed).not.toContain("08020000000");
    expect(printed).not.toContain("bola@example.com");
    expect(printed).not.toContain("Awolowo");
  });

  it("does not resolve a bank transfer belonging to a different customer", async () => {
    await seedSecondCustomer();
    await client.exec(`
      INSERT INTO bank_transfers (id, user_id, wallet_id, amount, recipient_bank_name,
        recipient_account_name, recipient_account_number)
      VALUES (79, '${OTHER_USER}', ${OTHER_WALLET}, 5000.00, 'Zenith', 'SOMEBODY ELSE', '0999999999');
      INSERT INTO transactions (from_wallet_id, to_wallet_id, amount, available_balance_before,
        available_balance_after, type, direction, status, note, created_at, gateway_transaction_reference)
      VALUES (${WALLET}, NULL, 5000.00, 10000.00, 5000.00, 'bank_transfer', 'DEBIT', 'completed',
              NULL, '2026-07-16T10:00:00Z', 'PP-XFER-79');
    `);
    const s = await assembleStatement({ userId: USER, from: FROM, to: TO });
    expect(s.rows[0]!.description).toBe("Bank transfer");
    expect(JSON.stringify(s.rows)).not.toContain("SOMEBODY ELSE");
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

    expect(pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    expect(pdf.subarray(-1024).toString("latin1")).toContain("%%EOF");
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
    const pageCount = (pdf.toString("latin1").match(/\/Type\s*\/Page[^s]/g) ?? []).length;
    expect(pageCount).toBeGreaterThan(1);
  });
});

const { lagosDayStart, lagosDayEnd } = await import("@workspace/statement-period");

describe("balances are struck at the exact dates asked for", () => {
  async function seedFiveMonths() {
    await client.exec(`
      INSERT INTO transactions
        (from_wallet_id, to_wallet_id, amount, available_balance_before, available_balance_after,
         type, direction, status, note, created_at)
      VALUES
        -- Before the range: sets what the opening balance must be.
        (NULL, ${WALLET}, 5000.00, 0.00,     5000.00,  'funding',       'CREDIT', 'completed', 'February inflow',  '2026-02-10T10:00:00Z'),
        (${WALLET}, NULL, 1000.00, 5000.00,  4000.00,  'bank_transfer', 'DEBIT',  'completed', 'Before the range', '2026-03-14T22:30:00Z'),
        -- Inside the range.
        (NULL, ${WALLET}, 2000.00, 4000.00,  6000.00,  'funding',       'CREDIT', 'completed', 'First in range',   '2026-03-15T08:00:00Z'),
        (${WALLET}, NULL, 500.00,  6000.00,  5500.00,  'airtime',       'DEBIT',  'completed', 'Mid range',        '2026-06-01T09:00:00Z'),
        (${WALLET}, NULL, 250.00,  5500.00,  5250.00,  'airtime',       'DEBIT',  'completed', 'Last in range',    '2026-08-20T21:00:00Z'),
        -- After the range: must not touch either figure.
        (NULL, ${WALLET}, 9999.00, 5250.00,  15249.00, 'funding',       'CREDIT', 'completed', 'After the range',  '2026-08-21T10:00:00Z');
    `);
  }

  it("opens at the balance carried into the start date and closes at the end date", async () => {
    await seedFiveMonths();
    const s = await assembleStatement({
      userId: USER,
      from: lagosDayStart(2026, 3, 15),
      to: lagosDayEnd(2026, 8, 20),
    });

    expect(s.openingBalance).toBe(4000);
    expect(s.closingBalance).toBe(5250);
    expect(s.balancesUnavailable).toBe(false);
    expect(s.rows).toHaveLength(3);
    expect(s.rows.map((r) => r.description)).toEqual([
      "First in range",
      "Mid range",
      "Last in range",
    ]);
  });

  it("moving the start date one day earlier moves the opening balance with it", async () => {
    await seedFiveMonths();
    const s = await assembleStatement({
      userId: USER,
      from: lagosDayStart(2026, 3, 14),
      to: lagosDayEnd(2026, 8, 20),
    });
    expect(s.openingBalance).toBe(5000);
    expect(s.closingBalance).toBe(5250);
    expect(s.rows).toHaveLength(4);
  });

  it("respects Lagos day boundaries at both ends", async () => {
    await seedFiveMonths();
    const s = await assembleStatement({
      userId: USER,
      from: lagosDayStart(2026, 3, 15),
      to: lagosDayEnd(2026, 8, 20),
    });
    const notes = s.rows.map((r) => r.description);
    expect(notes).not.toContain("Before the range");
    expect(notes).toContain("Last in range");
  });

  it("adds up: two adjacent ranges reconcile into one", async () => {
    await seedFiveMonths();
    const whole = await assembleStatement({
      userId: USER,
      from: lagosDayStart(2026, 3, 15),
      to: lagosDayEnd(2026, 8, 20),
    });
    const first = await assembleStatement({
      userId: USER,
      from: lagosDayStart(2026, 3, 15),
      to: lagosDayEnd(2026, 5, 31),
    });
    const second = await assembleStatement({
      userId: USER,
      from: lagosDayStart(2026, 6, 1),
      to: lagosDayEnd(2026, 8, 20),
    });

    expect(first.totals.count + second.totals.count).toBe(whole.totals.count);
    expect(first.totals.debits + second.totals.debits).toBe(whole.totals.debits);
    expect(first.totals.credits + second.totals.credits).toBe(whole.totals.credits);
    expect(second.openingBalance).toBe(first.closingBalance);
    expect(whole.openingBalance).toBe(first.openingBalance);
    expect(whole.closingBalance).toBe(second.closingBalance);
  });

  it("reports balances as unavailable rather than inventing them for a range with no snapshots", async () => {
    await client.exec(`
      INSERT INTO transactions
        (from_wallet_id, to_wallet_id, amount, available_balance_before, available_balance_after,
         type, direction, status, note, created_at)
      VALUES (${WALLET}, NULL, 100.00, NULL, NULL, 'airtime', 'DEBIT', 'completed', 'No snapshot', '2026-04-10T10:00:00Z');
    `);
    const s = await assembleStatement({
      userId: USER,
      from: lagosDayStart(2026, 4, 1),
      to: lagosDayEnd(2026, 4, 30),
    });
    expect(s.openingBalance).toBeNull();
    expect(s.closingBalance).toBeNull();
    expect(s.balancesUnavailable).toBe(true);
  });
});

describe("current and effective available balance", () => {
  it("prints the wallet's balance now as the current balance, and as available when nothing is held", async () => {
    await client.exec(`UPDATE wallets SET balance = 2780.18 WHERE id = ${WALLET}; UPDATE users SET pnd_restricted_at = NULL WHERE id = '${USER}'`);
    const data = await assembleStatement({ userId: USER, from: new Date("2026-01-01"), to: new Date("2026-12-31") });
    expect(data.balances).toEqual({ current: 2780.18, available: 2780.18, restricted: false });
  });

  it("prints available as 0 while the account is under Post No Debit, because nothing can be spent", async () => {
    await client.exec(`UPDATE wallets SET balance = 2780.18 WHERE id = ${WALLET}; UPDATE users SET pnd_restricted_at = now() WHERE id = '${USER}'`);
    const data = await assembleStatement({ userId: USER, from: new Date("2026-01-01"), to: new Date("2026-12-31") });
    expect(data.balances).toEqual({ current: 2780.18, available: 0, restricted: true });
    await client.exec(`UPDATE users SET pnd_restricted_at = NULL WHERE id = '${USER}'`);
  });
});

describe("the Reference Number is the one on the customer's receipt", () => {
  async function seedReferences() {
    await client.exec(`
      INSERT INTO bank_transfers (id, user_id, wallet_id, amount, recipient_account_name, recipient_bank_name, public_reference)
        VALUES (42, '${USER}', ${WALLET}, 2000.00, 'Bola Ade', 'GTBank', 'PPMA3DWVB2FD1E');
      INSERT INTO transactions
        (wallet_transaction_reference, from_wallet_id, to_wallet_id, amount, available_balance_before, available_balance_after,
         type, direction, status, note, created_at, gateway_transaction_reference)
      VALUES
        ('3f2b9c1a-7d4e-4f6a-9b2c-1e5d7a9c3b1f', NULL, ${WALLET}, 10000.00, 0.00, 10000.00, 'funding', 'CREDIT', 'completed', 'Inflow', '2026-07-03T10:00:00Z', NULL),
        ('5b1d0e7c-2a3f-4c6b-8d9e-0f1a2b3c4d5e', ${WALLET}, NULL, 2050.00, 10000.00, 7950.00, 'bank_transfer', 'DEBIT', 'completed', 'Bank transfer', '2026-07-10T12:00:00Z', 'PP-XFER-42'),
        ('9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d', ${WALLET}, NULL, 500.00, 7950.00, 7450.00, 'airtime', 'DEBIT', 'completed', 'Airtime MTN 08030000000', '2026-07-12T09:00:00Z', '9PAREXQHW1W1234567890123'),
        ('1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f', NULL, ${WALLET}, 300.00, 7450.00, 7750.00, 'bill_refund', 'CREDIT', 'completed', 'Refund: airtime', '2026-07-13T09:00:00Z', 'REFUND-7');
    `);
  }

  it("prints each row's reference exactly as the receipt does, in full", async () => {
    await seedReferences();
    const s = await assembleStatement({ userId: USER, from: FROM, to: TO });
    const refs = s.rows.map((r) => r.reference);
    const { displayReferenceFromUuid } = await import("../transactions/displayReference");
    expect(refs).toEqual([
      displayReferenceFromUuid("3f2b9c1a-7d4e-4f6a-9b2c-1e5d7a9c3b1f"), // wallet credit: the PP reference
      "PPMA3DWVB2FD1E", // bank transfer: its public reference
      "9PAREXQHW1W1234567890123", // airtime: the provider's own reference, all 24 characters
      displayReferenceFromUuid("1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f"), // REFUND-7 is just a row id
    ]);
  });

  it("agrees, row by row, with what the transaction list and receipt are served", async () => {
    await seedReferences();
    const s = await assembleStatement({ userId: USER, from: FROM, to: TO });
    const { withCounterparties } = await import("../transactions/counterparty");
    const raw = await testDb.select().from(schema.transactions).orderBy(schema.transactions.createdAt);
    const served = await withCounterparties(raw as any, WALLET);
    expect(s.rows.map((r) => r.reference)).toEqual(served.map((t: any) => t.customerReference));
  });

  it("is never shortened on the page", async () => {
    const { statementReference } = await import("../statement-format");
    expect(statementReference("9PAREXQHW1W1234567890123")).toBe("9PAREXQHW1W1234567890123");
    expect(statementReference("PP-1761234567890-12345678-bf9ddea9")).toBe("PP-1761234567890-12345678-bf9ddea9");
  });
});

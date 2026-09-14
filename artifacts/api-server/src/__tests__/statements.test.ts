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
      created_at timestamp DEFAULT now(), updated_at timestamp DEFAULT now(),
      postal_code                   varchar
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

    const transfer = s.rows.find((r) => r.description.startsWith("Bank transfer"))!;
    expect(transfer.providerReference).toBeNull();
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

/**
 * Naming the other party — against the database, not against the source text.
 *
 * The owner's real statement described every transfer as "Transfer to user", the literal
 * placeholder the internal-transfer route stores when the sender leaves the note blank.
 * A statement customers hand to landlords, embassies and lenders cannot decline to say
 * who they paid.
 *
 * The risk in fixing it is the opposite one, so it is pinned here too: resolving a
 * counterparty means reading a row that belongs to somebody else, and only their name
 * and institution may cross into this document.
 */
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
    // The exact defect photographed: the note carries no information, so the name is the
    // most useful thing the row can say.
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
    // "rent for August" is the entire reason the note field exists.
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
    /*
     * The whole surface of the disclosure. If a future change widens either lookup, this
     * fails — which is the only reason it is asserted against the assembled statement
     * rather than the description alone.
     */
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
    expect(printed).not.toContain("0123456789");   // recipient's account number
    expect(printed).not.toContain("08020000000");  // other customer's phone
    expect(printed).not.toContain("bola@example.com");
    expect(printed).not.toContain("Awolowo");      // their address
  });

  it("does not resolve a bank transfer belonging to a different customer", async () => {
    /*
     * `PP-XFER-<id>` is a global sequence, so a reference alone is not proof of
     * ownership. Without the userId predicate a crafted or mis-stamped reference would
     * pull another customer's recipient onto this statement.
     */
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


/**
 * An arbitrary date range, which is what the period selector now sends.
 *
 * The old flow could only ask for a whole calendar month, so "opening balance" was
 * always the balance at the start of a month — a boundary the ledger happens to have
 * a row near. A custom range puts the boundary anywhere, including in the middle of a
 * day with transactions on both sides of it, and the two figures a reader checks first
 * have to be the balance at exactly those two instants.
 *
 * Seeded across five months so a mid-March-to-mid-August range has history before it,
 * inside it, and after it.
 */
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

    // 4,000 is the balance the 14 March debit left behind — the money the customer
    // walked into 15 March with, not a figure recomputed from the rows on the page.
    expect(s.openingBalance).toBe(4000);
    // 5,250 is where the last transaction on 20 August left them. The 21 August
    // funding of 9,999 is outside the range and must not appear.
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
    // Now the 14 March debit is inside the period, so the opening balance is what it
    // started from — 5,000 — and the row count grows by one.
    expect(s.openingBalance).toBe(5000);
    expect(s.closingBalance).toBe(5250);
    expect(s.rows).toHaveLength(4);
  });

  it("respects Lagos day boundaries at both ends", async () => {
    /*
     * The 14 March row is at 22:30 UTC, which is 23:30 on the 14th in Lagos. A range
     * starting on the 15th must exclude it — and would not have, when the client sent
     * a UTC instant built from the browser's local midnight.
     *
     * The 20 August row is at 21:00 UTC, 22:00 Lagos: late on the last day, and the
     * kind of row a range that stopped at 00:59 Lagos would have dropped.
     */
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

    // No transaction counted twice and none missing.
    expect(first.totals.count + second.totals.count).toBe(whole.totals.count);
    expect(first.totals.debits + second.totals.debits).toBe(whole.totals.debits);
    expect(first.totals.credits + second.totals.credits).toBe(whole.totals.credits);
    // And the seam holds: the first statement's closing balance is the second's opening.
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

/**
 * Internal-transfer double-counting regression test.
 *
 * Implements the tracked technical task in docs/technical-tasks/db-integration-test-ci.md.
 *
 * ## What is being protected
 *
 * A PulsePay-to-PulsePay transfer is recorded as a double entry: two rows that
 * BOTH carry the same `fromWalletId` (sender) and `toWalletId` (recipient), and
 * are told apart only by `type` — `transfer_out` for the sender's leg and
 * `transfer_in` for the recipient's leg.
 *
 * That means the obvious way to fetch a wallet's statement —
 *
 *     fromWalletId = :w OR toWalletId = :w
 *
 * matches BOTH rows for BOTH wallets. Every internal transfer then appears twice
 * on both statements, and any figure summed from those rows (spending totals,
 * money-in/money-out, AI insights) is inflated by exactly the transfer amount.
 * This shipped twice: once in storage.getTransactions(), and again later in five
 * Money endpoints that queried `transactions` directly and so bypassed the fix.
 *
 * `walletStatementScope()` is the single predicate that resolves it, by
 * additionally excluding the leg that belongs to the counterparty.
 *
 * ## Why it is tested against a real database
 *
 * The thing being verified IS the SQL predicate. Asserting on a mocked query
 * builder would only confirm that the code calls the function we already know it
 * calls; it would not catch the predicate itself being wrong, which is precisely
 * the bug. PGlite runs real Postgres (compiled to WASM) in-process, so the
 * predicate is executed by an actual query planner with no external service.
 *
 * The negative control at the end is the important part: it runs the naive
 * predicate over the same rows and asserts that it DOES double-count. Without
 * it, a test that stopped exercising the scope at all would still pass and
 * silently stop protecting anything.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { PGlite } from "@electric-sql/pglite";

/** Sender's wallet id. */
const W_SENDER = 1;
/** Recipient's wallet id. */
const W_RECIPIENT = 2;
/** Amount moved by the single internal transfer under test. */
const TRANSFER = 5_000;
/** An unrelated single-sided debit on the sender, to prove normal rows still show. */
const AIRTIME = 500;

let db: PGlite;

/**
 * The predicate under test, expressed as SQL.
 *
 * Kept as a literal rather than imported from storage.ts because storage.ts
 * opens a real pg connection pool at module load, which would require a live
 * Postgres just to import it. The shape is asserted against the source in
 * `keeps parity with storage.walletStatementScope()` below so the two cannot
 * drift apart unnoticed.
 */
function walletStatementScopeSql(walletId: number): string {
  return `(
    (from_wallet_id = ${walletId} AND type <> 'transfer_in')
    OR
    (to_wallet_id = ${walletId} AND type <> 'transfer_out')
  )`;
}

/** The bug: what a naive statement query looks like. Used only as a control. */
function naiveScopeSql(walletId: number): string {
  return `(from_wallet_id = ${walletId} OR to_wallet_id = ${walletId})`;
}

async function rowsFor(scope: string): Promise<Array<{ type: string; amount: number }>> {
  const res = await db.query<{ type: string; amount: string }>(
    `SELECT type, amount FROM transactions WHERE ${scope} ORDER BY id`,
  );
  return res.rows.map((r) => ({ type: r.type, amount: Number(r.amount) }));
}

beforeAll(async () => {
  db = new PGlite();

  // Only the columns this predicate depends on — a full schema import would drag
  // in the pg pool, and would not make the assertions any stronger.
  await db.exec(`
    CREATE TABLE transactions (
      id             serial PRIMARY KEY,
      from_wallet_id integer,
      to_wallet_id   integer,
      amount         numeric(14,2) NOT NULL,
      type           text NOT NULL,
      direction      text,
      status         text NOT NULL DEFAULT 'completed',
      bill_provider  text,
      reconciliation_status         text,
      last_requery_at               timestamp,
      requery_attempts              integer NOT NULL DEFAULT 0,
      provider_status               text,
      reconciliation_note           text,
      meter_token                   text,
      meter_token_at                timestamp
    );
  `);

  // The double entry for ONE transfer: note both rows carry BOTH wallet ids.
  // This is what makes the naive predicate over-match.
  await db.exec(`
    INSERT INTO transactions (from_wallet_id, to_wallet_id, amount, type, direction) VALUES
      (${W_SENDER}, ${W_RECIPIENT}, ${TRANSFER}, 'transfer_out', 'DEBIT'),
      (${W_SENDER}, ${W_RECIPIENT}, ${TRANSFER}, 'transfer_in',  'CREDIT'),
      (${W_SENDER}, NULL,           ${AIRTIME},  'airtime',      'DEBIT');
  `);
});

afterAll(async () => {
  await db?.close();
});

describe("walletStatementScope — internal transfer double counting", () => {
  it("shows the sender only its own leg of the transfer", async () => {
    const rows = await rowsFor(walletStatementScopeSql(W_SENDER));
    const transferLegs = rows.filter((r) => r.type.startsWith("transfer_"));

    expect(transferLegs).toHaveLength(1);
    expect(transferLegs[0].type).toBe("transfer_out");
  });

  it("shows the recipient only its own leg of the transfer", async () => {
    const rows = await rowsFor(walletStatementScopeSql(W_RECIPIENT));
    const transferLegs = rows.filter((r) => r.type.startsWith("transfer_"));

    expect(transferLegs).toHaveLength(1);
    expect(transferLegs[0].type).toBe("transfer_in");
  });

  it("does not inflate the sender's outgoing total", async () => {
    const rows = await rowsFor(walletStatementScopeSql(W_SENDER));
    const out = rows
      .filter((r) => r.type === "transfer_out")
      .reduce((sum, r) => sum + r.amount, 0);

    // The pre-fix behaviour reported 10,000 here for a single 5,000 transfer.
    expect(out).toBe(TRANSFER);
  });

  it("does not inflate the recipient's incoming total", async () => {
    const rows = await rowsFor(walletStatementScopeSql(W_RECIPIENT));
    const inbound = rows
      .filter((r) => r.type === "transfer_in")
      .reduce((sum, r) => sum + r.amount, 0);

    expect(inbound).toBe(TRANSFER);
  });

  it("conserves money — what the sender sends equals what the recipient receives", async () => {
    const sent = (await rowsFor(walletStatementScopeSql(W_SENDER)))
      .filter((r) => r.type === "transfer_out")
      .reduce((s, r) => s + r.amount, 0);
    const received = (await rowsFor(walletStatementScopeSql(W_RECIPIENT)))
      .filter((r) => r.type === "transfer_in")
      .reduce((s, r) => s + r.amount, 0);

    expect(sent - received).toBe(0);
  });

  it("still includes ordinary single-sided rows", async () => {
    // Guards against 'fixing' the double count by over-filtering and dropping
    // legitimate activity (an airtime purchase has no counterparty wallet).
    const rows = await rowsFor(walletStatementScopeSql(W_SENDER));

    expect(rows.map((r) => r.type)).toContain("airtime");
    expect(rows).toHaveLength(2); // its transfer_out leg + the airtime debit
  });

  it("does not leak the counterparty's leg to an unrelated wallet", async () => {
    const rows = await rowsFor(walletStatementScopeSql(999));
    expect(rows).toHaveLength(0);
  });

  it("NEGATIVE CONTROL: the naive predicate really does double count", async () => {
    // If this ever fails, the fixture stopped reproducing the bug and every
    // assertion above became vacuous.
    const naive = await rowsFor(naiveScopeSql(W_SENDER));
    const legs = naive.filter((r) => r.type.startsWith("transfer_"));

    expect(legs).toHaveLength(2);
    expect(legs.reduce((s, r) => s + r.amount, 0)).toBe(TRANSFER * 2);
  });

  it("keeps parity with storage.walletStatementScope()", async () => {
    // The SQL above is a transcription of the Drizzle predicate. Read the real
    // source and assert the semantics still match, so a change to storage.ts
    // that this test no longer mirrors fails here instead of going unnoticed.
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(
      new URL("../../storage.ts", import.meta.url),
      "utf8",
    );
    const body = src.slice(src.indexOf("static walletStatementScope"));
    const scope = body.slice(0, body.indexOf("}"));

    expect(scope).toContain("transactions.fromWalletId, walletId");
    expect(scope).toContain('ne(transactions.type, "transfer_in")');
    expect(scope).toContain("transactions.toWalletId, walletId");
    expect(scope).toContain('ne(transactions.type, "transfer_out")');
  });
});

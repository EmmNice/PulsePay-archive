import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { PGlite } from "@electric-sql/pglite";

const W_SENDER = 1;
const W_RECIPIENT = 2;
const TRANSFER = 5_000;
const AIRTIME = 500;

let db: PGlite;

function walletStatementScopeSql(walletId: number): string {
  return `(
    (from_wallet_id = ${walletId} AND type <> 'transfer_in')
    OR
    (to_wallet_id = ${walletId} AND type <> 'transfer_out')
  )`;
}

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
    const rows = await rowsFor(walletStatementScopeSql(W_SENDER));

    expect(rows.map((r) => r.type)).toContain("airtime");
    expect(rows).toHaveLength(2);
  });

  it("does not leak the counterparty's leg to an unrelated wallet", async () => {
    const rows = await rowsFor(walletStatementScopeSql(999));
    expect(rows).toHaveLength(0);
  });

  it("NEGATIVE CONTROL: the naive predicate really does double count", async () => {
    const naive = await rowsFor(naiveScopeSql(W_SENDER));
    const legs = naive.filter((r) => r.type.startsWith("transfer_"));

    expect(legs).toHaveLength(2);
    expect(legs.reduce((s, r) => s + r.amount, 0)).toBe(TRANSFER * 2);
  });

  it("keeps parity with storage.walletStatementScope()", async () => {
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

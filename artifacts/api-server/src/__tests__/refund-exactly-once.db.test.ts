import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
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

const USER = "user-refund-1";

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE wallets (
      id       serial PRIMARY KEY,
      user_id  text NOT NULL,
      balance  numeric(10,2) NOT NULL DEFAULT 0,
      currency text NOT NULL DEFAULT 'NGN'
    );
    CREATE TABLE transactions (
      id                            serial PRIMARY KEY,
      -- NOT NULL uuid in the real schema, with a DB-side default so inserts that do not
      -- name it (the production code paths do not) still satisfy the constraint.
      wallet_transaction_reference  uuid NOT NULL DEFAULT gen_random_uuid(),
      gateway_transaction_reference text,
      from_wallet_id                integer,
      to_wallet_id                  integer,
      amount                        numeric(10,2) NOT NULL,
      available_balance_before      numeric(10,2),
      available_balance_after       numeric(10,2),
      type                          text NOT NULL,
      direction                     text,
      status                        text NOT NULL,
      note                          text,
      created_at                    timestamp NOT NULL DEFAULT now(),
      assigned_admin_id             text,
      transfer_note                 text,
      bill_provider                 text,
      reconciliation_status         text,
      last_requery_at               timestamp,
      requery_attempts              integer NOT NULL DEFAULT 0,
      provider_status               text,
      reconciliation_note           text,
      meter_token                   text,
      meter_token_at                timestamp
    );
    CREATE UNIQUE INDEX uniq_bill_refund_ref
      ON transactions (gateway_transaction_reference)
      WHERE gateway_transaction_reference LIKE 'REFUND-%';

    -- ── The bank-transfer refund path ────────────────────────────────────────
    -- Mirrors bank_transfers as far as approveTransferRefund touches it, plus the two
    -- guarantees that path rests on: the UNIQUE refund_transaction_id (one credit cannot be
    -- claimed by two transfers) and uniq_transfer_refund_ref (one transfer cannot produce two
    -- credits). The second is the one added by this pass, and it is why these tests exist:
    -- a source assertion can confirm the reference string is written, but only Postgres can
    -- confirm the index actually refuses the second insert.
    -- NOTE: SQL comments, not JS block comments — a backticked identifier inside this
    -- template literal would terminate the string. That has broken this repo's build twice.
    CREATE TABLE bank_transfers (
      id                      serial PRIMARY KEY,
      user_id                 text NOT NULL,
      wallet_id               integer NOT NULL,
      amount                  numeric(10,2) NOT NULL,
      fee                     numeric(10,2) NOT NULL DEFAULT 0,
      recipient_bank_code     text,
      recipient_bank_name     text,
      recipient_account_number text,
      recipient_account_name  text,
      narration               text,
      status                  text NOT NULL DEFAULT 'pending',
      gateway_reference       text,
      public_reference        text,
      refund_transaction_id   integer,
      refund_status           text,
      refund_reason           text,
      -- refund_requested_by / _at are the four-eyes counterpart to refund_actioned_by.
      -- They MUST be here even though this file asserts nothing about them: drizzle SELECTs
      -- every column in the model, so a column present in the schema and absent from this DDL
      -- fails every query in this file with "column does not exist". That is what happened when
      -- they were added, and it is why the repo convention is that test DDL mirrors the model.
      refund_requested_by     varchar,
      refund_requested_at     timestamp,
      refund_actioned_by      varchar,
      refund_actioned_at      timestamp,
      stuck_escalated_at      timestamp,
      created_at              timestamp NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX bank_transfers_refund_txn_key
      ON bank_transfers (refund_transaction_id)
      WHERE refund_transaction_id IS NOT NULL;
    CREATE UNIQUE INDEX uniq_transfer_refund_ref
      ON transactions (gateway_transaction_reference)
      WHERE gateway_transaction_reference LIKE 'XFER-REFUND-%';
  `);
});

beforeEach(async () => {
  await client.exec("DELETE FROM transactions; DELETE FROM bank_transfers; DELETE FROM wallets;");
  await client.exec("ALTER SEQUENCE transactions_id_seq RESTART WITH 1;");
  await client.exec("ALTER SEQUENCE wallets_id_seq RESTART WITH 1;");
  await client.exec("ALTER SEQUENCE bank_transfers_id_seq RESTART WITH 1;");
});

afterAll(async () => {
  await client.close();
});

async function seedRefundable(opts: { balance: string; amount: string; type?: string }) {
  const w = await client.query<{ id: number }>(
    `INSERT INTO wallets (user_id, balance) VALUES ($1, $2) RETURNING id`,
    [USER, opts.balance],
  );
  const walletId = w.rows[0]!.id;
  const t = await client.query<{ id: number }>(
    `INSERT INTO transactions (from_wallet_id, amount, type, status, note, direction)
       VALUES ($1, $2, $3, 'completed', 'Bill payment', 'DEBIT') RETURNING id`,
    [walletId, opts.amount, opts.type ?? "data"],
  );
  return { walletId, txId: t.rows[0]!.id };
}

const balanceOf = async (walletId: number): Promise<string> => {
  const r = await client.query<{ balance: string }>(`SELECT balance FROM wallets WHERE id = $1`, [walletId]);
  return r.rows[0]!.balance;
};

const refundCreditsFor = async (txId: number): Promise<number> => {
  const r = await client.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM transactions WHERE gateway_transaction_reference = $1`,
    [`REFUND-${txId}`],
  );
  return Number(r.rows[0]!.n);
};

describe("the index the guarantee rests on", () => {
  it("exists, and is both UNIQUE and PARTIAL", async () => {
    const res = await client.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE tablename = 'transactions' AND indexname = 'uniq_bill_refund_ref'`,
    );
    const def = res.rows[0]?.indexdef ?? "";
    expect(def, "uniq_bill_refund_ref is missing").toMatch(/UNIQUE/i);
    expect(def).toMatch(/gateway_transaction_reference/);
    expect(def, "the index must be PARTIAL to 'REFUND-%'").toMatch(/WHERE/i);
  });
});

describe("a refund happens exactly once", () => {
  it("credits the wallet and stamps the reference on the first call", async () => {
    const { walletId, txId } = await seedRefundable({ balance: "500.00", amount: "200.00" });

    const result = await storage.refundTransaction(txId);

    expect(result).not.toBeNull();
    expect(result!.amount).toBe("200.00");
    expect(await balanceOf(walletId)).toBe("700.00");
    expect(await refundCreditsFor(txId)).toBe(1);
    const orig = await client.query<{ status: string; note: string }>(
      `SELECT status, note FROM transactions WHERE id = $1`,
      [txId],
    );
    expect(orig.rows[0]!.note).toContain("[Refunded]");
  });

  it("REFUSES a sequential second refund, and moves no money", async () => {
    const { walletId, txId } = await seedRefundable({ balance: "500.00", amount: "200.00" });

    const first = await storage.refundTransaction(txId);
    const balanceAfterFirst = await balanceOf(walletId);
    const second = await storage.refundTransaction(txId);

    expect(first).not.toBeNull();
    expect(second, "a second refund must report 'nothing to refund'").toBeNull();
    expect(await balanceOf(walletId)).toBe(balanceAfterFirst);
    expect(await refundCreditsFor(txId)).toBe(1);
  });

  it("REFUSES overlapping refunds of the same transaction — one credit, one movement", async () => {
    const { walletId, txId } = await seedRefundable({ balance: "1000.00", amount: "250.00" });

    const results = await Promise.allSettled([
      storage.refundTransaction(txId),
      storage.refundTransaction(txId),
      storage.refundTransaction(txId),
    ]);

    const credited = results.filter(
      (r) => r.status === "fulfilled" && r.value !== null,
    ).length;
    expect(credited, "more than one call reported a successful refund").toBeLessThanOrEqual(1);
    expect(await refundCreditsFor(txId), "duplicate refund credit rows").toBe(1);
    expect(await balanceOf(walletId), "balance moved more than once").toBe("1250.00");
  });

  it("keeps the wallet balance equal to the ledger after repeated attempts", async () => {
    const { walletId, txId } = await seedRefundable({ balance: "800.00", amount: "300.00" });

    await storage.refundTransaction(txId);
    await storage.refundTransaction(txId).catch(() => null);
    await storage.refundTransaction(txId).catch(() => null);

    const credits = await client.query<{ sum: string | null }>(
      `SELECT COALESCE(SUM(amount), 0)::text AS sum FROM transactions
         WHERE to_wallet_id = $1 AND status = 'completed'`,
      [walletId],
    );
    const opening = 800;
    const expected = (opening + Number(credits.rows[0]!.sum ?? 0)).toFixed(2);
    expect(await balanceOf(walletId)).toBe(expected);
  });
});

describe("refunds never exceed what is refundable", () => {
  it("returns the original amount and never more, however many times it is called", async () => {
    const { walletId, txId } = await seedRefundable({ balance: "0.00", amount: "150.00" });

    for (let i = 0; i < 5; i++) await storage.refundTransaction(txId).catch(() => null);

    const total = await client.query<{ sum: string | null }>(
      `SELECT COALESCE(SUM(amount), 0)::text AS sum FROM transactions
         WHERE gateway_transaction_reference = $1`,
      [`REFUND-${txId}`],
    );
    expect(Number(total.rows[0]!.sum)).toBe(150);
    expect(await balanceOf(walletId)).toBe("150.00");
  });

  it("refuses to refund a bank transfer through this path at all", async () => {
    const { walletId, txId } = await seedRefundable({
      balance: "500.00",
      amount: "200.00",
      type: "bank_transfer",
    });

    await expect(storage.refundTransaction(txId)).rejects.toThrow(/BANK_TRANSFER_REFUND_BLOCKED/);
    expect(await balanceOf(walletId)).toBe("500.00");
    expect(await refundCreditsFor(txId)).toBe(0);
  });

  it("refuses a transaction that has no wallet to refund to", async () => {
    const t = await client.query<{ id: number }>(
      `INSERT INTO transactions (amount, type, status, note) VALUES ('50.00','data','completed','x') RETURNING id`,
    );
    await expect(storage.refundTransaction(t.rows[0]!.id)).rejects.toThrow(/No wallet/i);
  });

  it("refuses a transaction that does not exist", async () => {
    await expect(storage.refundTransaction(999_999)).rejects.toThrow(/not found/i);
  });
});

describe("the row lock is still there", () => {
  it("takes FOR UPDATE on the original transaction", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const src = readFileSync(join(__dirname, "..", "storage.ts"), "utf8");
    const at = src.indexOf("async refundTransactionInner(");
    expect(at, "refundTransactionInner not found").toBeGreaterThan(-1);
    const body = src.slice(at, at + 3000);
    expect(body).toMatch(/SELECT id FROM transactions WHERE id = \$\{txId\} FOR UPDATE/);
    expect(body).toMatch(/SELECT id FROM wallets WHERE id = \$\{orig\.fromWalletId\} FOR UPDATE/);
  });
});

async function seedFlaggedTransfer(opts: {
  balance: string;
  amount: string;
  fee?: string;
  refundStatus?: string | null;
}) {
  const w = await client.query<{ id: number }>(
    `INSERT INTO wallets (user_id, balance) VALUES ($1, $2) RETURNING id`,
    [USER, opts.balance],
  );
  const walletId = w.rows[0]!.id;
  const t = await client.query<{ id: number }>(
    `INSERT INTO bank_transfers
       (user_id, wallet_id, amount, fee, recipient_account_name, recipient_account_number,
        status, refund_status, refund_reason)
     VALUES ($1, $2, $3, $4, 'ADA OKAFOR', '0123456789', 'failed', $5, 'provider rejected')
     RETURNING id`,
    [
      USER,
      walletId,
      opts.amount,
      opts.fee ?? "0.00",
      "refundStatus" in opts ? opts.refundStatus : "REQUESTED",
    ],
  );
  return { walletId, transferId: t.rows[0]!.id };
}

const transferRefundCreditsFor = async (transferId: number): Promise<number> => {
  const r = await client.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM transactions WHERE gateway_transaction_reference = $1`,
    [`XFER-REFUND-${transferId}`],
  );
  return Number(r.rows[0]!.n);
};

async function seedPendingBankTransfer(opts: { balance: string; amount: string; fee?: string }) {
  const w = await client.query<{ id: number }>(
    `INSERT INTO wallets (user_id, balance) VALUES ($1, $2) RETURNING id`,
    [USER, opts.balance],
  );
  const walletId = w.rows[0]!.id;
  const t = await client.query<{ id: number }>(
    `INSERT INTO bank_transfers
       (user_id, wallet_id, amount, fee, recipient_account_name, recipient_account_number, status)
     VALUES ($1, $2, $3, $4, 'ADA OKAFOR', '0123456789', 'pending')
     RETURNING id`,
    [USER, walletId, opts.amount, opts.fee ?? "0.00"],
  );
  return { walletId, transferId: t.rows[0]!.id };
}

describe("resolving a stuck pending transfer as 'already refunded elsewhere' moves no money", () => {
  it("marks it failed/REFUNDED, links NO credit, and leaves the balance untouched", async () => {
    const { walletId, transferId } = await seedPendingBankTransfer({ balance: "0.00", amount: "1000.00", fee: "50.00" });

    const r = await storage.resolveTransferAsRefundedElsewhere(transferId, "admin-1", "refunded via manual credit 10 Sep");
    expect(r).toMatchObject({ resolved: true, previousStatus: "pending", userId: USER });

    const bt = await client.query<{
      status: string; refund_status: string; refund_transaction_id: number | null;
      refund_actioned_by: string; refund_reason: string;
    }>(
      `SELECT status, refund_status, refund_transaction_id, refund_actioned_by, refund_reason
         FROM bank_transfers WHERE id = $1`,
      [transferId],
    );
    const row = bt.rows[0]!;
    expect(row.status).toBe("failed");
    expect(row.refund_status).toBe("REFUNDED");
    expect(row.refund_transaction_id).toBeNull();
    expect(row.refund_actioned_by).toBe("admin-1");
    expect(row.refund_reason).toContain("already refunded elsewhere");

    expect(await balanceOf(walletId)).toBe("0.00");
    expect(await transferRefundCreditsFor(transferId)).toBe(0);
  });

  it("is idempotent — a second call refuses and still moves no money", async () => {
    const { walletId, transferId } = await seedPendingBankTransfer({ balance: "0.00", amount: "1000.00" });

    expect(await storage.resolveTransferAsRefundedElsewhere(transferId, "admin-1", "already made whole")).toMatchObject({ resolved: true });
    expect(await storage.resolveTransferAsRefundedElsewhere(transferId, "admin-2", "again")).toEqual({ resolved: false, currentStatus: "failed" });

    expect(await balanceOf(walletId)).toBe("0.00");
    expect(await transferRefundCreditsFor(transferId)).toBe(0);
  });

  it("refuses a transfer that is not pending, so it cannot overwrite a resolved or in-flight record", async () => {
    const { walletId, transferId } = await seedPendingBankTransfer({ balance: "0.00", amount: "500.00" });
    await client.exec(`UPDATE bank_transfers SET status = 'completed' WHERE id = ${transferId}`);

    expect(await storage.resolveTransferAsRefundedElsewhere(transferId, "admin-1", "should be refused")).toEqual({ resolved: false, currentStatus: "completed" });

    const bt = await client.query<{ status: string; refund_status: string | null }>(
      `SELECT status, refund_status FROM bank_transfers WHERE id = $1`,
      [transferId],
    );
    expect(bt.rows[0]!.status).toBe("completed");
    expect(bt.rows[0]!.refund_status).toBeNull();
    expect(await balanceOf(walletId)).toBe("0.00");
  });

  it("returns null for a transfer that does not exist", async () => {
    expect(await storage.resolveTransferAsRefundedElsewhere(999999, "admin-1", "nope")).toBeNull();
  });

  it("settles the original debit's pending statement line to failed (bookkeeping, not a credit)", async () => {
    const { walletId, transferId } = await seedPendingBankTransfer({ balance: "0.00", amount: "750.00" });
    await client.query(
      `INSERT INTO transactions (from_wallet_id, amount, type, status, gateway_transaction_reference, direction)
         VALUES ($1, $2, 'bank_transfer', 'pending', $3, 'DEBIT')`,
      [walletId, "750.00", `PP-XFER-${transferId}`],
    );

    await storage.resolveTransferAsRefundedElsewhere(transferId, "admin-1", "made whole manually");

    const line = await client.query<{ status: string }>(
      `SELECT status FROM transactions WHERE gateway_transaction_reference = $1`,
      [`PP-XFER-${transferId}`],
    );
    expect(line.rows[0]!.status).toBe("failed");
    expect(await balanceOf(walletId)).toBe("0.00");
    expect(await transferRefundCreditsFor(transferId)).toBe(0);
  });
});

describe("the transfer refund index", () => {
  it("exists, and is both UNIQUE and PARTIAL", async () => {
    const res = await client.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes
        WHERE tablename = 'transactions' AND indexname = 'uniq_transfer_refund_ref'`,
    );
    const def = res.rows[0]?.indexdef ?? "";
    expect(def, "uniq_transfer_refund_ref is missing").toMatch(/UNIQUE/i);
    expect(def).toMatch(/gateway_transaction_reference/);
    expect(def, "must be PARTIAL to 'XFER-REFUND-%'").toMatch(/WHERE/i);
  });

  it("is disjoint from the bill refund index, so the two id spaces cannot collide", async () => {
    await client.exec(`
      INSERT INTO transactions (amount, type, status, gateway_transaction_reference)
        VALUES ('1.00', 'bill_refund', 'completed', 'REFUND-5');
      INSERT INTO transactions (amount, type, status, gateway_transaction_reference)
        VALUES ('1.00', 'reversal', 'completed', 'XFER-REFUND-5');
    `);
    const r = await client.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM transactions
        WHERE gateway_transaction_reference IN ('REFUND-5', 'XFER-REFUND-5')`,
    );
    expect(Number(r.rows[0]!.n)).toBe(2);
  });
});

describe("a transfer refund happens exactly once", () => {
  it("credits amount PLUS fee and stamps the deterministic reference", async () => {
    const { walletId, transferId } = await seedFlaggedTransfer({
      balance: "0.00",
      amount: "1000.00",
      fee: "50.00",
    });

    const result = await storage.approveTransferRefund(transferId, "admin-1");

    expect(result).toEqual({ refunded: 1050 });
    expect(await balanceOf(walletId)).toBe("1050.00");
    expect(await transferRefundCreditsFor(transferId)).toBe(1);
  });

  it("links the credit to the transfer in both directions", async () => {
    const { transferId } = await seedFlaggedTransfer({ balance: "0.00", amount: "500.00" });
    await storage.approveTransferRefund(transferId, "admin-1");

    const bt = await client.query<{ refund_transaction_id: number; refund_status: string; refund_actioned_by: string }>(
      `SELECT refund_transaction_id, refund_status, refund_actioned_by FROM bank_transfers WHERE id = $1`,
      [transferId],
    );
    const row = bt.rows[0]!;
    expect(row.refund_status).toBe("REFUNDED");
    expect(row.refund_actioned_by).toBe("admin-1");
    expect(row.refund_transaction_id).toBeGreaterThan(0);

    const credit = await client.query<{ gateway_transaction_reference: string; type: string; direction: string }>(
      `SELECT gateway_transaction_reference, type, direction FROM transactions WHERE id = $1`,
      [row.refund_transaction_id],
    );
    expect(credit.rows[0]!.gateway_transaction_reference).toBe(`XFER-REFUND-${transferId}`);
    expect(credit.rows[0]!.type).toBe("reversal");
    expect(credit.rows[0]!.direction).toBe("CREDIT");

    expect(Number(credit.rows[0]!.gateway_transaction_reference.split("-").pop())).toBe(transferId);
  });

  it("REFUSES a second approval and moves no money", async () => {
    const { walletId, transferId } = await seedFlaggedTransfer({
      balance: "0.00",
      amount: "1000.00",
      fee: "50.00",
    });

    expect(await storage.approveTransferRefund(transferId, "admin-1")).toEqual({ refunded: 1050 });
    expect(await storage.approveTransferRefund(transferId, "admin-2")).toBeNull();

    expect(await balanceOf(walletId)).toBe("1050.00");
    expect(await transferRefundCreditsFor(transferId)).toBe(1);
  });

  it("refuses when the transfer was never flagged for refund", async () => {
    const { walletId, transferId } = await seedFlaggedTransfer({
      balance: "0.00",
      amount: "1000.00",
      refundStatus: null,
    });
    expect(await storage.approveTransferRefund(transferId, "admin-1")).toBeNull();
    expect(await balanceOf(walletId)).toBe("0.00");
    expect(await transferRefundCreditsFor(transferId)).toBe(0);
  });

  it("refuses an already-REJECTED refund", async () => {
    const { walletId, transferId } = await seedFlaggedTransfer({
      balance: "0.00",
      amount: "1000.00",
      refundStatus: "REJECTED",
    });
    expect(await storage.approveTransferRefund(transferId, "admin-1")).toBeNull();
    expect(await balanceOf(walletId)).toBe("0.00");
  });
});

describe("the database refuses a duplicate even when the status guard is bypassed", () => {
  it("does not double-credit when refund_status is forced back to REQUESTED", async () => {
    const { walletId, transferId } = await seedFlaggedTransfer({
      balance: "0.00",
      amount: "1000.00",
      fee: "50.00",
    });
    await storage.approveTransferRefund(transferId, "admin-1");
    expect(await balanceOf(walletId)).toBe("1050.00");

    await client.exec(
      `UPDATE bank_transfers SET refund_status = 'REQUESTED', refund_transaction_id = NULL WHERE id = ${transferId}`,
    );

    expect(await storage.approveTransferRefund(transferId, "admin-2")).toBeNull();

    expect(await balanceOf(walletId)).toBe("1050.00");
    expect(await transferRefundCreditsFor(transferId)).toBe(1);
  });

  it("rolls back the whole transaction, leaving refund_status untouched by the failed attempt", async () => {
    const { walletId, transferId } = await seedFlaggedTransfer({
      balance: "0.00",
      amount: "1000.00",
    });
    await storage.approveTransferRefund(transferId, "admin-1");
    await client.exec(
      `UPDATE bank_transfers SET refund_status = 'REQUESTED', refund_transaction_id = NULL WHERE id = ${transferId}`,
    );

    await storage.approveTransferRefund(transferId, "admin-2");

    const bt = await client.query<{ refund_status: string }>(
      `SELECT refund_status FROM bank_transfers WHERE id = $1`,
      [transferId],
    );
    expect(bt.rows[0]!.refund_status).toBe("REQUESTED");
    expect(await balanceOf(walletId)).toBe("1000.00");
  });
});

describe("the transfer refund's ledger row reconciles", () => {
  it("chains its balance snapshots exactly", async () => {
    const { walletId, transferId } = await seedFlaggedTransfer({
      balance: "1000.10",
      amount: "0.20",
    });
    await storage.approveTransferRefund(transferId, "admin-1");

    const credit = await client.query<{
      available_balance_before: string;
      available_balance_after: string;
      amount: string;
    }>(
      `SELECT available_balance_before, available_balance_after, amount
         FROM transactions WHERE gateway_transaction_reference = $1`,
      [`XFER-REFUND-${transferId}`],
    );
    const row = credit.rows[0]!;
    expect(row.available_balance_before).toBe("1000.10");
    expect(row.available_balance_after).toBe("1000.30");
    expect(await balanceOf(walletId)).toBe("1000.30");
    expect(Number(row.available_balance_before) + Number(row.amount)).toBeCloseTo(
      Number(row.available_balance_after),
      2,
    );
  });

  it("settles the original debit's statement line rather than deleting it", async () => {
    const { walletId, transferId } = await seedFlaggedTransfer({ balance: "0.00", amount: "500.00" });
    await client.query(
      `INSERT INTO transactions (from_wallet_id, amount, type, status, direction, gateway_transaction_reference)
         VALUES ($1, '500.00', 'bank_transfer', 'pending', 'DEBIT', $2)`,
      [walletId, `PP-XFER-${transferId}`],
    );

    await storage.approveTransferRefund(transferId, "admin-1");

    const rows = await client.query<{ type: string; status: string; direction: string }>(
      `SELECT type, status, direction FROM transactions ORDER BY id`,
    );
    expect(rows.rows).toHaveLength(2);
    expect(rows.rows[0]).toMatchObject({ type: "bank_transfer", status: "failed", direction: "DEBIT" });
    expect(rows.rows[1]).toMatchObject({ type: "reversal", status: "completed", direction: "CREDIT" });
  });
});

async function approveTransferRefundInnerSource(): Promise<string> {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const src = readFileSync(join(__dirname, "..", "storage.ts"), "utf8");
  const at = src.indexOf("async approveTransferRefundInner(");
  expect(at, "approveTransferRefundInner not found").toBeGreaterThan(-1);
  const end = src.indexOf("async rejectTransferRefund", at);
  expect(end, "rejectTransferRefund not found — the end anchor moved").toBeGreaterThan(at);
  return src
    .slice(at, end)
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

describe("the transfer refund's row locks are still there", () => {
  it("takes FOR UPDATE on the transfer and on the wallet", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const body = await approveTransferRefundInnerSource();
    expect(body).toMatch(/SELECT id FROM bank_transfers WHERE id = \$\{transferId\} FOR UPDATE/);
    expect(body).toMatch(/SELECT id FROM wallets WHERE id = \$\{transfer\.walletId\} FOR UPDATE/);
    expect(body).toMatch(/refundStatus !== "REQUESTED"/);
  });

  it("builds its snapshots with the shared money helper, not hand-rolled arithmetic", async () => {
    const body = await approveTransferRefundInnerSource();
    expect(body, "the refund credit must use runningBalance(...)").toMatch(
      /\.\.\.runningBalance\(w\.balance, total\.toFixed\(2\), "CREDIT"\)/,
    );
    expect(body).not.toMatch(/availableBalanceBefore:\s*\(/);
    expect(body).not.toMatch(/balanceAfter - total/);
  });
});

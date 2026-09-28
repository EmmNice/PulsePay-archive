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

const { storage, transferLedgerReference } = await import("../storage");

const USER = "user-xfer-1";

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
    CREATE TABLE bank_transfers (
      id                       serial PRIMARY KEY,
      user_id                  text NOT NULL,
      wallet_id                integer NOT NULL,
      amount                   numeric(10,2) NOT NULL,
      fee                      numeric(10,2) NOT NULL DEFAULT 0,
      recipient_bank_code      text,
      recipient_bank_name      text,
      recipient_account_number text,
      recipient_account_name   text,
      narration                text,
      status                   text NOT NULL DEFAULT 'pending',
      gateway_reference        text,
      created_at               timestamp NOT NULL DEFAULT now(),
      refund_status            text,
      refund_reason            text,
      -- Mirrors the model: drizzle SELECTs every column, so a column in the schema and
      -- absent here fails every query in this file with "column does not exist".
      refund_requested_by      varchar,
      refund_requested_at      timestamp,
      refund_actioned_by       text,
      refund_actioned_at       timestamp,
      stuck_escalated_at       timestamp,
      -- The customer-facing reference, and the structural link from a refund to its transfer.
      -- Mirrors the model: drizzle SELECTs every declared column, so a short table fails reads.
      public_reference         text,
      refund_transaction_id    integer
    );
    CREATE UNIQUE INDEX bank_transfers_refund_txn_key
      ON bank_transfers (refund_transaction_id) WHERE refund_transaction_id IS NOT NULL;
  `);
});

beforeEach(async () => {
  await client.exec("DELETE FROM transactions; DELETE FROM bank_transfers; DELETE FROM wallets;");
  await client.exec("ALTER SEQUENCE transactions_id_seq RESTART WITH 1;");
  await client.exec("ALTER SEQUENCE bank_transfers_id_seq RESTART WITH 1;");
  await client.exec("ALTER SEQUENCE wallets_id_seq RESTART WITH 1;");
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterAll(async () => {
  await client.close();
});

async function seedPendingTransfer(opts: { amount?: string; fee?: string } = {}) {
  const w = await client.query<{ id: number }>(
    `INSERT INTO wallets (user_id, balance) VALUES ($1, '5000.00') RETURNING id`,
    [USER],
  );
  const walletId = w.rows[0]!.id;
  const t = await client.query<{ id: number }>(
    `INSERT INTO bank_transfers
       (user_id, wallet_id, amount, fee, recipient_account_name, recipient_account_number, status)
     VALUES ($1, $2, $3, $4, 'FATAI GANIU', '1100011303', 'pending') RETURNING id`,
    [USER, walletId, opts.amount ?? "1000.00", opts.fee ?? "50.00"],
  );
  const transferId = t.rows[0]!.id;
  const ledger = await client.query<{ id: number }>(
    `INSERT INTO transactions
       (from_wallet_id, amount, type, status, direction, gateway_transaction_reference, note)
     VALUES ($1, $2, 'bank_transfer', 'pending', 'DEBIT', $3, 'Bank transfer to FATAI GANIU')
     RETURNING id`,
    [walletId, "1050.00", transferLedgerReference(transferId)],
  );
  return { walletId, transferId, ledgerId: ledger.rows[0]!.id };
}

const ledgerStatus = async (id: number): Promise<string> => {
  const r = await client.query<{ status: string }>(`SELECT status FROM transactions WHERE id = $1`, [id]);
  return r.rows[0]!.status;
};

const transferStatus = async (id: number): Promise<string> => {
  const r = await client.query<{ status: string }>(`SELECT status FROM bank_transfers WHERE id = $1`, [id]);
  return r.rows[0]!.status;
};

describe("the reference both tables are joined on", () => {
  it("is one expression, so the two sides cannot drift", () => {
    expect(transferLedgerReference(3)).toBe("PP-XFER-3");
  });
});

describe("a transfer confirmed later settles its statement line", () => {
  it("marks the ledger row completed when the reconciler confirms SUCCESS", async () => {
    const { transferId, ledgerId } = await seedPendingTransfer();

    await storage.updateBankTransferStatus(transferId, "completed", "PP-XFER-1");

    expect(await transferStatus(transferId)).toBe("completed");
    expect(await ledgerStatus(ledgerId)).toBe("completed");
  });

  it("marks the ledger row failed when the transfer is flagged for refund", async () => {
    const { transferId, ledgerId } = await seedPendingTransfer();

    const flagged = await storage.flagTransferForRefund(
      transferId,
      "Provider reported the transfer failed. (9PSB responseCode 43: Transaction not found)",
    );

    expect(flagged).toEqual({ flagged: true });
    expect(await transferStatus(transferId)).toBe("failed");
    expect(await ledgerStatus(ledgerId)).toBe("failed");
  });

  it("settles the line on an idempotent redelivery of the same outcome", async () => {
    const { transferId, ledgerId } = await seedPendingTransfer();
    await client.query(`UPDATE bank_transfers SET status = 'completed' WHERE id = $1`, [transferId]);
    expect(await ledgerStatus(ledgerId)).toBe("pending");

    await storage.updateBankTransferStatus(transferId, "completed");

    expect(await ledgerStatus(ledgerId)).toBe("completed");
  });
});

describe("approving the refund closes a line flagged before this existed", () => {
  it("settles a line left pending by an older flag", async () => {
    const { walletId, transferId, ledgerId } = await seedPendingTransfer();
    await client.query(
      `UPDATE bank_transfers SET status = 'failed', refund_status = 'REQUESTED' WHERE id = $1`,
      [transferId],
    );
    expect(await ledgerStatus(ledgerId)).toBe("pending");

    const result = await storage.approveTransferRefund(transferId, "admin-1");

    expect(result).toEqual({ refunded: 1050 });
    expect(await ledgerStatus(ledgerId)).toBe("failed");
    const w = await client.query<{ balance: string }>(`SELECT balance FROM wallets WHERE id = $1`, [walletId]);
    expect(Number(w.rows[0]!.balance)).toBeCloseTo(6050, 2);
  });

  it("does not credit twice when approval is repeated", async () => {
    const { walletId, transferId } = await seedPendingTransfer();
    await client.query(
      `UPDATE bank_transfers SET status = 'failed', refund_status = 'REQUESTED' WHERE id = $1`,
      [transferId],
    );

    await storage.approveTransferRefund(transferId, "admin-1");
    const second = await storage.approveTransferRefund(transferId, "admin-1");

    expect(second).toBeNull();
    const w = await client.query<{ balance: string }>(`SELECT balance FROM wallets WHERE id = $1`, [walletId]);
    expect(Number(w.rows[0]!.balance)).toBeCloseTo(6050, 2);
  });
});

describe("the refund credit is structurally linked to its transfer", () => {
  const flagged = async () => {
    const seeded = await seedPendingTransfer();
    await client.query(
      `UPDATE bank_transfers SET status = 'failed', refund_status = 'REQUESTED' WHERE id = $1`,
      [seeded.transferId],
    );
    return seeded;
  };

  it("records the id of the credit it created", async () => {
    const { transferId } = await flagged();
    await storage.approveTransferRefund(transferId, "admin-1");

    const t = await client.query<{ refund_transaction_id: number | null }>(
      `SELECT refund_transaction_id FROM bank_transfers WHERE id = $1`,
      [transferId],
    );
    const linked = t.rows[0]!.refund_transaction_id;
    expect(linked).not.toBeNull();

    const credit = await client.query<{ type: string; amount: string; direction: string }>(
      `SELECT type, amount, direction FROM transactions WHERE id = $1`,
      [linked],
    );
    expect(credit.rows[0]!.type).toBe("reversal");
    expect(credit.rows[0]!.direction).toBe("CREDIT");
    expect(Number(credit.rows[0]!.amount)).toBeCloseTo(1050, 2);
  });

  it("makes 'refunded exactly once' answerable by a join instead of by amount", async () => {
    const { transferId } = await flagged();
    await storage.approveTransferRefund(transferId, "admin-1");

    const joined = await client.query<{ credits: string }>(
      `SELECT count(t.id) AS credits
         FROM bank_transfers bt
         JOIN transactions t ON t.id = bt.refund_transaction_id
        WHERE bt.id = $1`,
      [transferId],
    );
    expect(Number(joined.rows[0]!.credits)).toBe(1);
  });

  it("is not confused by a SECOND transfer of the identical amount on the same wallet", async () => {
    const first = await flagged();
    const second = await flagged();

    await client.query(`UPDATE bank_transfers SET wallet_id = $1 WHERE id = $2`, [
      first.walletId,
      second.transferId,
    ]);

    await storage.approveTransferRefund(first.transferId, "admin-1");
    await storage.approveTransferRefund(second.transferId, "admin-1");

    const rows = await client.query<{ id: number; refund_transaction_id: number }>(
      `SELECT id, refund_transaction_id FROM bank_transfers
        WHERE id IN ($1, $2) ORDER BY id`,
      [first.transferId, second.transferId],
    );
    const [a, b] = rows.rows;
    expect(a!.refund_transaction_id).not.toBeNull();
    expect(b!.refund_transaction_id).not.toBeNull();
    expect(a!.refund_transaction_id).not.toBe(b!.refund_transaction_id);
  });

  it("leaves the link NULL when no refund was approved", async () => {
    const { transferId } = await seedPendingTransfer();
    const t = await client.query<{ refund_transaction_id: number | null }>(
      `SELECT refund_transaction_id FROM bank_transfers WHERE id = $1`,
      [transferId],
    );
    expect(t.rows[0]!.refund_transaction_id).toBeNull();
  });

  it("cannot let one credit be claimed as the refund for two transfers", async () => {
    const first = await flagged();
    const second = await flagged();
    await storage.approveTransferRefund(first.transferId, "admin-1");

    const t = await client.query<{ refund_transaction_id: number }>(
      `SELECT refund_transaction_id FROM bank_transfers WHERE id = $1`,
      [first.transferId],
    );
    const creditId = t.rows[0]!.refund_transaction_id;

    await expect(
      client.query(`UPDATE bank_transfers SET refund_transaction_id = $1 WHERE id = $2`, [
        creditId,
        second.transferId,
      ]),
    ).rejects.toThrow();
  });
});

describe("what it must not touch", () => {
  it("leaves a ledger row that is already terminal alone", async () => {
    const { transferId, ledgerId } = await seedPendingTransfer();
    await client.query(`UPDATE transactions SET status = 'completed' WHERE id = $1`, [ledgerId]);

    await storage.flagTransferForRefund(transferId, "flagged after the line had settled");

    expect(await ledgerStatus(ledgerId)).toBe("completed");
  });

  it("touches only the row belonging to THIS transfer", async () => {
    const first = await seedPendingTransfer();
    const second = await seedPendingTransfer();
    await client.query(
      `UPDATE transactions SET gateway_transaction_reference = $1 WHERE id = $2`,
      [`${transferLedgerReference(first.transferId)}1`, second.ledgerId],
    );

    await storage.updateBankTransferStatus(first.transferId, "completed");

    expect(await ledgerStatus(first.ledgerId)).toBe("completed");
    expect(await ledgerStatus(second.ledgerId), "a neighbouring reference was settled too").toBe("pending");
  });

  it("does not settle a row of another type carrying the same reference", async () => {
    const { walletId, transferId, ledgerId } = await seedPendingTransfer();
    const other = await client.query<{ id: number }>(
      `INSERT INTO transactions
         (to_wallet_id, amount, type, status, direction, gateway_transaction_reference, note)
       VALUES ($1, '1050.00', 'reversal', 'pending', 'CREDIT', $2, 'Refund') RETURNING id`,
      [walletId, transferLedgerReference(transferId)],
    );

    await storage.updateBankTransferStatus(transferId, "completed");

    expect(await ledgerStatus(ledgerId)).toBe("completed");
    expect(await ledgerStatus(other.rows[0]!.id)).toBe("pending");
  });

  it("does not settle anything for a non-terminal status", async () => {
    const { transferId, ledgerId } = await seedPendingTransfer();
    await storage.updateBankTransferStatus(transferId, "pending");
    expect(await ledgerStatus(ledgerId)).toBe("pending");
  });

  it("still settles the transfer when there is no ledger row to settle", async () => {
    const w = await client.query<{ id: number }>(
      `INSERT INTO wallets (user_id, balance) VALUES ($1, '100.00') RETURNING id`,
      [USER],
    );
    const t = await client.query<{ id: number }>(
      `INSERT INTO bank_transfers (user_id, wallet_id, amount, status)
       VALUES ($1, $2, '10.00', 'pending') RETURNING id`,
      [USER, w.rows[0]!.id],
    );

    await expect(storage.updateBankTransferStatus(t.rows[0]!.id, "completed")).resolves.toBeDefined();
    expect(await transferStatus(t.rows[0]!.id)).toBe("completed");
  });
});

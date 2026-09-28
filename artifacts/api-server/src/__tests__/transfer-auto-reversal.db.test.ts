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

const { storage, SYSTEM_REVERSAL_ACTOR } = await import("../storage");

const USER = "user-autorev-1";

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE wallets (
      id serial PRIMARY KEY, user_id text NOT NULL,
      balance numeric(10,2) NOT NULL DEFAULT 0, currency text NOT NULL DEFAULT 'NGN'
    );
    CREATE TABLE transactions (
      id serial PRIMARY KEY,
      wallet_transaction_reference uuid NOT NULL DEFAULT gen_random_uuid(),
      gateway_transaction_reference text,
      from_wallet_id integer, to_wallet_id integer,
      amount numeric(10,2) NOT NULL,
      available_balance_before numeric(10,2), available_balance_after numeric(10,2),
      type text NOT NULL, direction text, status text NOT NULL, note text,
      created_at timestamp NOT NULL DEFAULT now(),
      assigned_admin_id text, transfer_note text, bill_provider text,
      reconciliation_status text, last_requery_at timestamp,
      requery_attempts integer NOT NULL DEFAULT 0,
      provider_status text, reconciliation_note text,
      meter_token text, meter_token_at timestamp
    );
    CREATE TABLE bank_transfers (
      id serial PRIMARY KEY, user_id text NOT NULL, wallet_id integer NOT NULL,
      amount numeric(10,2) NOT NULL, fee numeric(10,2) NOT NULL DEFAULT 0,
      recipient_bank_code text, recipient_bank_name text,
      recipient_account_number text, recipient_account_name text, narration text,
      status text NOT NULL DEFAULT 'pending',
      gateway_reference text, public_reference text,
      refund_transaction_id integer, refund_status text, refund_reason text,
      refund_requested_by varchar, refund_requested_at timestamp,
      refund_actioned_by varchar, refund_actioned_at timestamp,
      stuck_escalated_at timestamp,
      created_at timestamp NOT NULL DEFAULT now()
    );
    CREATE TABLE notifications (
      id serial PRIMARY KEY, user_id text NOT NULL,
      title text NOT NULL, body text NOT NULL,
      type text NOT NULL DEFAULT 'info', is_read boolean NOT NULL DEFAULT false,
      category varchar(16), icon_type varchar(24), short_summary text, image_url text,
      action_type varchar(16), action_target text, action_label varchar(48),
      broadcast_id varchar(64), created_at timestamp NOT NULL DEFAULT now()
    );
    CREATE TABLE push_outbox (
      id serial PRIMARY KEY, dedupe_key text NOT NULL, user_id varchar NOT NULL,
      title text NOT NULL, body text NOT NULL,
      data jsonb NOT NULL DEFAULT '{}', image_url text,
      channel_id varchar(32) NOT NULL DEFAULT 'general',
      status varchar(16) NOT NULL DEFAULT 'pending',
      attempts integer NOT NULL DEFAULT 0,
      next_attempt_at timestamp NOT NULL DEFAULT now(),
      last_error text, created_at timestamp NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX idx_push_outbox_dedupe ON push_outbox (dedupe_key);
    CREATE UNIQUE INDEX uniq_transfer_refund_ref
      ON transactions (gateway_transaction_reference)
      WHERE gateway_transaction_reference LIKE 'XFER-REFUND-%';
    CREATE UNIQUE INDEX bank_transfers_refund_txn_key
      ON bank_transfers (refund_transaction_id)
      WHERE refund_transaction_id IS NOT NULL;
  `);
});

beforeEach(async () => {
  await client.exec(
    "DELETE FROM push_outbox; DELETE FROM notifications; DELETE FROM transactions; DELETE FROM bank_transfers; DELETE FROM wallets;",
  );
  await client.exec("ALTER SEQUENCE transactions_id_seq RESTART WITH 1;");
  await client.exec("ALTER SEQUENCE wallets_id_seq RESTART WITH 1;");
  await client.exec("ALTER SEQUENCE bank_transfers_id_seq RESTART WITH 1;");
});

afterAll(async () => {
  await client.close();
});

async function seedDebitedPendingTransfer(opts: {
  balance: string;
  amount: string;
  fee: string;
}) {
  const w = await client.query<{ id: number }>(
    `INSERT INTO wallets (user_id, balance) VALUES ($1, $2) RETURNING id`,
    [USER, opts.balance],
  );
  const walletId = w.rows[0]!.id;

  const t = await client.query<{ id: number }>(
    `INSERT INTO bank_transfers
       (user_id, wallet_id, amount, fee, recipient_account_name, recipient_account_number, status)
     VALUES ($1, $2, $3, $4, 'ADAEZE OKONKWO', '0123456789', 'pending') RETURNING id`,
    [USER, walletId, opts.amount, opts.fee],
  );
  const transferId = t.rows[0]!.id;

  const total = (Number(opts.amount) + Number(opts.fee)).toFixed(2);
  await client.query(
    `INSERT INTO transactions
       (from_wallet_id, amount, type, status, direction, note, gateway_transaction_reference)
     VALUES ($1, $2, 'bank_transfer', 'pending', 'DEBIT', 'Transfer', $3)`,
    [walletId, total, `PP-XFER-${transferId}`],
  );

  return { walletId, transferId, total };
}

const transferRow = async (id: number) => {
  const r = await client.query<{
    status: string;
    refund_status: string | null;
    refund_reason: string | null;
    refund_requested_by: string | null;
    refund_actioned_by: string | null;
    refund_transaction_id: number | null;
  }>(
    `SELECT status, refund_status, refund_reason, refund_requested_by, refund_actioned_by,
            refund_transaction_id FROM bank_transfers WHERE id = $1`,
    [id],
  );
  return r.rows[0]!;
};

const balanceOf = async (walletId: number) => {
  const r = await client.query<{ balance: string }>(`SELECT balance FROM wallets WHERE id = $1`, [walletId]);
  return r.rows[0]!.balance;
};

const reversalCreditsFor = async (transferId: number) => {
  const r = await client.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM transactions WHERE gateway_transaction_reference = $1`,
    [`XFER-REFUND-${transferId}`],
  );
  return Number(r.rows[0]!.n);
};

const ledgerStatusFor = async (transferId: number) => {
  const r = await client.query<{ status: string }>(
    `SELECT status FROM transactions
      WHERE gateway_transaction_reference = $1 AND type = 'bank_transfer'`,
    [`PP-XFER-${transferId}`],
  );
  return r.rows[0]?.status;
};

describe("the money comes back without a human", () => {
  it("credits amount + fee and settles every row in one call", async () => {
    const { walletId, transferId } = await seedDebitedPendingTransfer({
      balance: "500.00",
      amount: "2000.00",
      fee: "50.00",
    });

    const outcome = await storage.autoReverseFailedTransfer(
      transferId,
      "The provider rejected the payout at dispatch with a confirmed FAILED response.",
    );

    expect(outcome).toEqual({ returned: 2050 });
    expect(await balanceOf(walletId)).toBe("2550.00");

    const row = await transferRow(transferId);
    expect(row.status).toBe("failed");
    expect(row.refund_status).toBe("REFUNDED");
    expect(row.refund_transaction_id).not.toBeNull();

    expect(await ledgerStatusFor(transferId)).toBe("failed");
  });

  it("records the system as the actor and NOBODY as the requester", async () => {
    const { transferId } = await seedDebitedPendingTransfer({
      balance: "0.00",
      amount: "100.00",
      fee: "0.00",
    });

    await storage.autoReverseFailedTransfer(transferId, "No provider configured.");
    const row = await transferRow(transferId);

    expect(row.refund_requested_by).toBeNull();
    expect(row.refund_actioned_by).toBe(SYSTEM_REVERSAL_ACTOR);
    expect(SYSTEM_REVERSAL_ACTOR).toMatch(/^system:/);
  });

  it("keeps the evidence, not just the verdict", async () => {
    const { transferId } = await seedDebitedPendingTransfer({
      balance: "0.00",
      amount: "100.00",
      fee: "0.00",
    });

    await storage.autoReverseFailedTransfer(
      transferId,
      "The provider refused the request before it created a transaction. Confirmed by a status " +
        "query: 9PSB responseCode 43: Transaction not found. No money left PulsePay.",
    );

    const row = await transferRow(transferId);
    expect(row.refund_reason).toContain("responseCode 43");
    expect(row.refund_reason).toContain("No money left PulsePay");
  });

  it("tells the customer, once", async () => {
    const { transferId } = await seedDebitedPendingTransfer({
      balance: "0.00",
      amount: "300.00",
      fee: "25.00",
    });

    await storage.autoReverseFailedTransfer(transferId, "Confirmed FAILED.");

    const notes = await client.query<{ title: string; body: string }>(
      `SELECT title, body FROM notifications ORDER BY id`,
    );
    expect(notes.rows).toHaveLength(1);
    expect(notes.rows[0]!.body).toContain("325.00");

    const push = await client.query<{ n: string }>(`SELECT count(*)::text AS n FROM push_outbox`);
    expect(Number(push.rows[0]!.n)).toBe(1);
  });
});

describe("it cannot pay twice", () => {
  it("returns the money once however many times it is called", async () => {
    const { walletId, transferId } = await seedDebitedPendingTransfer({
      balance: "0.00",
      amount: "1000.00",
      fee: "50.00",
    });

    const first = await storage.autoReverseFailedTransfer(transferId, "Confirmed FAILED.");
    const second = await storage.autoReverseFailedTransfer(transferId, "Confirmed FAILED again.");
    const third = await storage.autoReverseFailedTransfer(transferId, "And again.");

    expect(first).toEqual({ returned: 1050 });
    expect(second).toBeNull();
    expect(third).toBeNull();

    expect(await balanceOf(walletId)).toBe("1050.00");
    expect(await reversalCreditsFor(transferId)).toBe(1);
  });

  it("cannot be used to reverse a transfer that actually completed", async () => {
    const { walletId, transferId } = await seedDebitedPendingTransfer({
      balance: "0.00",
      amount: "700.00",
      fee: "0.00",
    });
    await client.query(`UPDATE bank_transfers SET status = 'completed' WHERE id = $1`, [transferId]);

    const outcome = await storage.autoReverseFailedTransfer(transferId, "Mistaken call.");

    expect(outcome).toBeNull();
    expect(await balanceOf(walletId)).toBe("0.00");
    expect(await reversalCreditsFor(transferId)).toBe(0);
    expect((await transferRow(transferId)).status).toBe("completed");
  });

  it("never throws, because an escaping error would free the idempotency key", async () => {
    await expect(storage.autoReverseFailedTransfer(999_999, "no such transfer")).resolves.not.toThrow;
    await expect(storage.autoReverseFailedTransfer(999_999, "no such transfer")).resolves.toBeNull();

    const { transferId } = await seedDebitedPendingTransfer({
      balance: "0.00",
      amount: "100.00",
      fee: "0.00",
    });
    await client.exec("ALTER TABLE wallets RENAME TO wallets_hidden;");
    let outcome: unknown;
    try {
      outcome = await storage.autoReverseFailedTransfer(transferId, "Confirmed FAILED.");
    } finally {
      await client.exec("ALTER TABLE wallets_hidden RENAME TO wallets;");
    }

    expect(outcome).toEqual({ queuedForAdmin: true });
    expect(await reversalCreditsFor(transferId)).toBe(0);
  });

  it("survives the unique index having already taken the credit", async () => {
    const { walletId, transferId } = await seedDebitedPendingTransfer({
      balance: "0.00",
      amount: "400.00",
      fee: "0.00",
    });

    await client.query(
      `INSERT INTO transactions
         (to_wallet_id, amount, type, status, direction, note, gateway_transaction_reference)
       VALUES ($1, '400.00', 'reversal', 'completed', 'CREDIT', 'earlier credit', $2)`,
      [walletId, `XFER-REFUND-${transferId}`],
    );

    const outcome = await storage.autoReverseFailedTransfer(transferId, "Confirmed FAILED.");

    expect(outcome).toEqual({ queuedForAdmin: true });
    expect(await reversalCreditsFor(transferId)).toBe(1);
    expect(await balanceOf(walletId)).toBe("0.00");

    const row = await transferRow(transferId);
    expect(row.refund_status).toBe("REQUESTED");
    expect(row.refund_reason).toContain("Confirmed FAILED");
  });
});

describe("the human approval queue is still the only route for a human request", () => {
  it("never auto-approves a refund a PERSON asked for", async () => {
    const { walletId, transferId } = await seedDebitedPendingTransfer({
      balance: "0.00",
      amount: "900.00",
      fee: "0.00",
    });

    const flagged = await storage.flagTransferForRefund(
      transferId,
      "Customer says the beneficiary never received it.",
      "admin-alice",
    );
    expect(flagged).toEqual({ flagged: true });

    const outcome = await storage.autoReverseFailedTransfer(transferId, "Confirmed FAILED.");
    expect(outcome).toBeNull();

    expect(await balanceOf(walletId)).toBe("0.00");
    expect(await reversalCreditsFor(transferId)).toBe(0);

    const row = await transferRow(transferId);
    expect(row.refund_status).toBe("REQUESTED");
    expect(row.refund_requested_by).toBe("admin-alice");
    expect(row.refund_actioned_by).toBeNull();
  });

  it("still refuses self-approval by the admin who asked", async () => {
    const { transferId } = await seedDebitedPendingTransfer({
      balance: "0.00",
      amount: "900.00",
      fee: "0.00",
    });
    await storage.flagTransferForRefund(transferId, "Requested by Alice.", "admin-alice");

    await expect(storage.approveTransferRefund(transferId, "admin-alice")).rejects.toThrow(
      "REFUND_SELF_APPROVAL",
    );

    await expect(storage.approveTransferRefund(transferId, "admin-bob")).resolves.toEqual({
      refunded: 900,
    });
  });
});

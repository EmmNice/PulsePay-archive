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

const USER = "user-notify-1";
const ADMIN_A = "admin-alice";
const ADMIN_B = "admin-bob";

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
      requery_attempts integer NOT NULL DEFAULT 0, provider_status text,
      reconciliation_note text, meter_token text, meter_token_at timestamp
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
  await client.exec("ALTER SEQUENCE transactions_id_seq RESTART WITH 5000;");
  await client.exec("ALTER SEQUENCE bank_transfers_id_seq RESTART WITH 1;");
  await client.exec("ALTER SEQUENCE wallets_id_seq RESTART WITH 1;");
});

afterAll(async () => {
  await client.close();
});

async function seedFlaggedTransfer(opts: { amount?: string; fee?: string; requestedBy?: string | null } = {}) {
  const { amount = "1000.00", fee = "50.00", requestedBy = ADMIN_A } = opts;
  const w = await client.query<{ id: number }>(
    `INSERT INTO wallets (user_id, balance) VALUES ($1, '0.00') RETURNING id`,
    [USER],
  );
  const walletId = w.rows[0]!.id;
  const t = await client.query<{ id: number }>(
    `INSERT INTO bank_transfers
       (user_id, wallet_id, amount, fee, recipient_account_name, recipient_account_number, status)
     VALUES ($1, $2, $3, $4, 'FATAI GANIU', '1100011303', 'pending') RETURNING id`,
    [USER, walletId, amount, fee],
  );
  const transferId = t.rows[0]!.id;
  await storage.flagTransferForRefund(transferId, "provider reported FAILED", requestedBy ?? undefined);
  return { walletId, transferId };
}

const pushRows = async () =>
  (
    await client.query<{
      dedupe_key: string;
      user_id: string;
      title: string;
      body: string;
      channel_id: string;
      data: unknown;
    }>(`SELECT dedupe_key, user_id, title, body, channel_id, data FROM push_outbox ORDER BY id`)
  ).rows;

const inAppRows = async () =>
  (
    await client.query<{ user_id: string; title: string; body: string; type: string }>(
      `SELECT user_id, title, body, type FROM notifications ORDER BY id`,
    )
  ).rows;

const balanceOf = async (walletId: number) =>
  (await client.query<{ balance: string }>(`SELECT balance FROM wallets WHERE id = $1`, [walletId]))
    .rows[0]!.balance;

const creditIdOf = async (transferId: number) =>
  (
    await client.query<{ id: number }>(
      `SELECT id FROM transactions WHERE gateway_transaction_reference = $1`,
      [`XFER-REFUND-${transferId}`],
    )
  ).rows[0]?.id ?? null;

describe("an approved refund tells the customer", () => {
  it("writes one push and one in-app notification, addressed to the refunded customer", async () => {
    const { walletId, transferId } = await seedFlaggedTransfer();

    expect(await storage.approveTransferRefund(transferId, ADMIN_B)).toEqual({ refunded: 1050 });

    const push = await pushRows();
    const inApp = await inAppRows();
    expect(push).toHaveLength(1);
    expect(inApp).toHaveLength(1);

    expect(push[0]!.user_id).toBe(USER);
    expect(inApp[0]!.user_id).toBe(USER);
    expect(push[0]!.user_id).not.toBe(ADMIN_B);

    expect(await balanceOf(walletId)).toBe("1050.00");
  });

  it("states the amount that was actually returned — the transfer AND its fee", async () => {
    const { transferId } = await seedFlaggedTransfer({ amount: "1000.00", fee: "50.00" });
    await storage.approveTransferRefund(transferId, ADMIN_B);

    const [push] = await pushRows();
    expect(push!.body).toContain("₦1,050.00");
    expect(push!.body).not.toContain("₦1,000.00");
  });

  it("routes to the transactions channel and links to the statement", async () => {
    const { transferId } = await seedFlaggedTransfer();
    await storage.approveTransferRefund(transferId, ADMIN_B);

    const [push] = await pushRows();
    const [inApp] = await inAppRows();
    expect(push!.channel_id).toBe("transactions");
    expect(push!.data).toEqual({ url: "/transactions" });
    expect(inApp!.type).toBe("success");
  });

  it("keys the notification on the CREDIT row, not on the transfer", async () => {
    const { transferId } = await seedFlaggedTransfer();
    await storage.approveTransferRefund(transferId, ADMIN_B);

    const creditId = await creditIdOf(transferId);
    expect(creditId).not.toBeNull();
    expect(creditId).not.toBe(transferId);

    const [push] = await pushRows();
    expect(push!.dedupe_key).toBe(`transfer-refund:${creditId}`);
    expect(push!.dedupe_key).not.toBe(`transfer-refund:${transferId}`);
  });
});

describe("no money moved means no notification", () => {
  it("says nothing when the refund is REJECTED", async () => {
    const { walletId, transferId } = await seedFlaggedTransfer();

    await storage.rejectTransferRefund(transferId, ADMIN_B);

    expect(await pushRows()).toHaveLength(0);
    expect(await inAppRows()).toHaveLength(0);
    expect(await balanceOf(walletId)).toBe("0.00");
  });

  it("says nothing when a self-approval is refused", async () => {
    const { transferId } = await seedFlaggedTransfer({ requestedBy: ADMIN_A });

    await expect(storage.approveTransferRefund(transferId, ADMIN_A)).rejects.toThrow(
      "REFUND_SELF_APPROVAL",
    );

    expect(await pushRows()).toHaveLength(0);
    expect(await inAppRows()).toHaveLength(0);
  });

  it("says nothing on a second approval of an already-refunded transfer", async () => {
    const { transferId } = await seedFlaggedTransfer();

    await storage.approveTransferRefund(transferId, ADMIN_B);
    expect(await storage.approveTransferRefund(transferId, ADMIN_B)).toBeNull();

    expect(await pushRows()).toHaveLength(1);
    expect(await inAppRows()).toHaveLength(1);
  });

  it("says nothing when the duplicate-refund index rolls the transaction back", async () => {
    const { walletId, transferId } = await seedFlaggedTransfer();
    await storage.approveTransferRefund(transferId, ADMIN_B);
    expect(await inAppRows()).toHaveLength(1);

    await client.exec(
      `UPDATE bank_transfers SET refund_status = 'REQUESTED', refund_transaction_id = NULL WHERE id = ${transferId}`,
    );
    expect(await storage.approveTransferRefund(transferId, ADMIN_B)).toBeNull();

    expect(await pushRows()).toHaveLength(1);
    expect(await inAppRows()).toHaveLength(1);
    expect(await balanceOf(walletId)).toBe("1050.00");
  });
});

describe("the notification is not allowed to fail the refund", () => {
  it("still refunds when both notification tables are missing", async () => {
    const { walletId, transferId } = await seedFlaggedTransfer();
    await client.exec("DROP TABLE push_outbox; DROP TABLE notifications;");

    try {
      expect(await storage.approveTransferRefund(transferId, ADMIN_B)).toEqual({ refunded: 1050 });
      expect(await balanceOf(walletId)).toBe("1050.00");

      const r = await client.query<{ refund_status: string; refund_transaction_id: number }>(
        `SELECT refund_status, refund_transaction_id FROM bank_transfers WHERE id = $1`,
        [transferId],
      );
      expect(r.rows[0]!.refund_status).toBe("REFUNDED");
      expect(r.rows[0]!.refund_transaction_id).toBe(await creditIdOf(transferId));
    } finally {
      await client.exec(`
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
      `);
    }
  });

  it("still notifies afterwards, proving the harness restored itself", async () => {
    const { transferId } = await seedFlaggedTransfer();
    await storage.approveTransferRefund(transferId, ADMIN_B);
    expect(await pushRows()).toHaveLength(1);
  });
});

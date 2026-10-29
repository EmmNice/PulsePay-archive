import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from "vitest";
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

const getTopupStatus = vi.fn();
const getBillsPaymentStatus = vi.fn();
let recoveryEnabled = true;
let sandboxHost = true;

vi.mock("../psb-vas", () => ({
  psbVasEnabled: false,
  get psbVasRecoveryEnabled() { return recoveryEnabled; },
  vasSandboxMode: () => sandboxHost,
  toPsbNetworkName: (n: string) => n.trim().toUpperCase(),
  purchaseAirtime: vi.fn(),
  purchaseData: vi.fn(),
  getTopupStatus: (...a: unknown[]) => getTopupStatus(...(a as [])),
  getBillerFields: vi.fn(),
  validateBillerInputs: vi.fn(),
  initiateBillsPayment: vi.fn(),
  getBillsPaymentStatus: (...a: unknown[]) => getBillsPaymentStatus(...(a as [])),
  isVasTimeout: () => false,
  isVasDefinitiveFailure: () => false,
  isVasProviderFault: () => false,
  vasResponseCode: () => "",
  psbVasDebitAccountConfigured: true,
}));

const { reconcilePendingBills } = await import("../psb-bills.js");
const { RECONCILIATION_COLUMNS_SQL, RECONCILIATION_INDEX_SQL } = await import(
  "../migrate_reconciliation"
);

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
      meter_token                   text,
      meter_token_at                timestamp
    );
    /* The refund guarantee IS this index, so it is real here rather than mocked. */
    CREATE UNIQUE INDEX uniq_bill_refund_ref
      ON transactions (gateway_transaction_reference)
      WHERE gateway_transaction_reference LIKE 'REFUND-%';
    CREATE TABLE platform_revenue (
      id             serial PRIMARY KEY,
      type           text NOT NULL,
      amount         numeric(10,2) NOT NULL,
      wholesale_cost numeric(10,2),
      net_margin     numeric(10,2),
      reference_id   text,
      description    text,
      created_at     timestamp DEFAULT now()
    );
  `);
  for (const stmt of RECONCILIATION_COLUMNS_SQL) await client.exec(stmt);
  await client.exec(RECONCILIATION_INDEX_SQL);
});

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  recoveryEnabled = true;
  getTopupStatus.mockReset();
  getBillsPaymentStatus.mockReset();
  await client.exec(`
    DELETE FROM platform_revenue; DELETE FROM transactions; DELETE FROM wallets;
    ALTER SEQUENCE transactions_id_seq RESTART WITH 1;
    ALTER SEQUENCE wallets_id_seq RESTART WITH 1;
  `);
});

async function seedProcessing(opts: {
  minutesOld: number;
  balance?: string;
  type?: string;
  providerReference?: string;
}) {
  const w = await client.query<{ id: number }>(
    `INSERT INTO wallets (user_id, balance) VALUES ('u-1', $1) RETURNING id`,
    [opts.balance ?? "500.00"],
  );
  const walletId = w.rows[0]!.id;
  const t = await client.query<{ id: number }>(
    `INSERT INTO transactions
       (from_wallet_id, amount, type, status, direction, note, bill_provider,
        gateway_transaction_reference, created_at)
     VALUES ($1, '100.00', $2, 'processing', 'DEBIT', 'Airtime', 'psb', $4,
             now() - ($3 || ' minutes')::interval)
     RETURNING id`,
    [walletId, opts.type ?? "airtime", String(opts.minutesOld), opts.providerReference ?? null],
  );
  return { walletId, txId: t.rows[0]!.id };
}

async function seedRefundedMissingCredit() {
  const w = await client.query<{ id: number }>(
    `INSERT INTO wallets (user_id, balance) VALUES ('u-refund', '500.00') RETURNING id`,
  );
  const walletId = w.rows[0]!.id;
  const t = await client.query<{ id: number }>(
    `INSERT INTO transactions
       (from_wallet_id, amount, type, status, direction, note, bill_provider,
        gateway_transaction_reference, created_at)
     VALUES ($1, '100.00', 'airtime', 'refunded', 'DEBIT', 'Airtime', 'psb',
             '9PAR80000000000001', now() - interval '10 minutes')
     RETURNING id`,
    [walletId],
  );
  return { walletId, txId: t.rows[0]!.id };
}

const rowOf = async (txId: number) =>
  (
    await client.query<{
      status: string;
      reconciliation_status: string | null;
      reconciliation_note: string | null;
      provider_status: string | null;
      last_requery_at: string | null;
      requery_attempts: number;
    }>(
      `SELECT status, reconciliation_status, reconciliation_note, provider_status,
              last_requery_at, requery_attempts
         FROM transactions WHERE id = $1`,
      [txId],
    )
  ).rows[0]!;

const balanceOf = async (walletId: number) =>
  (await client.query<{ balance: string }>(`SELECT balance FROM wallets WHERE id = $1`, [walletId]))
    .rows[0]!.balance;

const refundRows = async (txId: number) =>
  (
    await client.query(`SELECT id FROM transactions WHERE gateway_transaction_reference = $1`, [
      `REFUND-${txId}`,
    ])
  ).rows;

const refundDetails = async (txId: number) =>
  (
    await client.query<{
      amount: string;
      type: string;
      direction: string;
      to_wallet_id: number;
    }>(
      `SELECT amount, type, direction, to_wallet_id
         FROM transactions WHERE gateway_transaction_reference = $1`,
      [`REFUND-${txId}`],
    )
  ).rows;

async function waitOutBackoff(txId: number): Promise<void> {
  await client.query(
    `UPDATE transactions SET last_requery_at = last_requery_at - interval '7 hours' WHERE id = $1`,
    [txId],
  );
}

describe("a stated verdict is acted on", () => {
  it("requeries the stored namespaced reference instead of rebuilding it for the current era", async () => {
    await seedProcessing({
      minutesOld: 5,
      providerReference: "9PAR80000000000001",
    });
    getTopupStatus.mockResolvedValue({ status: "success" });

    await reconcilePendingBills();

    expect(getTopupStatus).toHaveBeenCalledWith("9PAR80000000000001");
  });

  it("refuses a stored reference that identifies a different transaction", async () => {
    const { txId } = await seedProcessing({
      minutesOld: 5,
      providerReference: "9PAR80000000000099",
    });

    await reconcilePendingBills();

    expect(getTopupStatus).not.toHaveBeenCalled();
    expect((await rowOf(txId)).status).toBe("processing");
  });

  it("completes a vend 9PSB confirms", async () => {
    const { walletId, txId } = await seedProcessing({ minutesOld: 5 });
    getTopupStatus.mockResolvedValue({ status: "success" });

    await reconcilePendingBills();

    const row = await rowOf(txId);
    expect(row.status).toBe("completed");
    expect(row.reconciliation_status).toBeNull();
    expect(await balanceOf(walletId)).toBe("500.00");
  });

  it("refunds a vend 9PSB says failed, immediately", async () => {
    const { walletId, txId } = await seedProcessing({ minutesOld: 5 });
    getTopupStatus.mockResolvedValue({ status: "failed" });

    await reconcilePendingBills();

    const row = await rowOf(txId);
    expect(row.status).toBe("refunded");
    expect(await balanceOf(walletId)).toBe("600.00");
    expect(await refundRows(txId)).toHaveLength(1);
    expect(row.reconciliation_status).toBeNull();
  });

  it("refunds a stated failure even after the deadline has passed", async () => {
    const { walletId, txId } = await seedProcessing({ minutesOld: 90 });
    getTopupStatus.mockResolvedValue({ status: "failed" });

    await reconcilePendingBills();

    expect((await rowOf(txId)).status).toBe("refunded");
    expect(await balanceOf(walletId)).toBe("600.00");
  });
});

describe("sandbox testing returns an unconfirmed vend", () => {
  it("refunds once past the deadline when the provider never confirmed it", async () => {
    sandboxHost = true;
    const { walletId, txId } = await seedProcessing({ minutesOld: 90, balance: "500.00" });
    getTopupStatus.mockResolvedValue({ status: "pending" });

    await reconcilePendingBills();
    await reconcilePendingBills();

    const row = await rowOf(txId);
    expect(row.status).toBe("refunded");
    expect(row.reconciliation_status).toBe("RESOLVED");
    expect(await refundRows(txId)).toHaveLength(1);
    expect(Number(await balanceOf(walletId))).toBeGreaterThan(500);
  });

  it("does not wait out the requery backoff once the deadline has passed", async () => {
    sandboxHost = true;
    const { txId } = await seedProcessing({ minutesOld: 120 });
    await client.query(`UPDATE transactions SET requery_attempts = 11, last_requery_at = now() WHERE id = $1`, [txId]);
    getTopupStatus.mockResolvedValue({ status: "pending" });
    await reconcilePendingBills();
    expect((await rowOf(txId)).status).toBe("refunded");
  });

  it("can be switched off, and then escalates instead", async () => {
    sandboxHost = true;
    process.env.SANDBOX_REFUND_UNRESOLVED_BILLS = "false";
    try {
      const { txId } = await seedProcessing({ minutesOld: 90 });
      getTopupStatus.mockResolvedValue({ status: "pending" });
      await reconcilePendingBills();
      const row = await rowOf(txId);
      expect(row.status).toBe("processing");
      expect(row.reconciliation_status).toBe("REQUIRED");
    } finally {
      delete process.env.SANDBOX_REFUND_UNRESOLVED_BILLS;
    }
  });
});

describe("silence is not a verdict (live)", () => {
  beforeEach(() => { sandboxHost = false; });
  afterEach(() => { sandboxHost = true; });

  it("leaves an unresolved row alone while it is within the deadline", async () => {
    const { walletId, txId } = await seedProcessing({ minutesOld: 5 });
    getTopupStatus.mockResolvedValue({ status: "pending" });

    await reconcilePendingBills();

    const row = await rowOf(txId);
    expect(row.status).toBe("processing");
    expect(row.reconciliation_status).toBeNull();
    expect(await balanceOf(walletId)).toBe("500.00");
    expect(await refundRows(txId)).toHaveLength(0);
  });

  it("escalates past the deadline WITHOUT refunding", async () => {
    const { walletId, txId } = await seedProcessing({ minutesOld: 26 * 60, balance: "500.00" });
    getTopupStatus.mockResolvedValue({ status: "pending" });

    await reconcilePendingBills();

    const row = await rowOf(txId);
    expect(row.status).toBe("processing");
    expect(await balanceOf(walletId)).toBe("500.00");
    expect(await refundRows(txId)).toHaveLength(0);
    expect(row.reconciliation_status).toBe("REQUIRED");
    expect(row.reconciliation_note).toMatch(/confirm with 9PSB before refunding/i);
  });

  it("escalates rather than refunds when 9PSB has no record of the reference", async () => {
    const { walletId, txId } = await seedProcessing({ minutesOld: 26 * 60 });
    getTopupStatus.mockResolvedValue({ status: "404" });

    await reconcilePendingBills();

    const row = await rowOf(txId);
    expect(row.status).toBe("processing");
    expect(await balanceOf(walletId)).toBe("500.00");
    expect(row.reconciliation_status).toBe("REQUIRED");
  });

  it("uses the bills endpoint for electricity and cable, and escalates those too", async () => {
    const { walletId, txId } = await seedProcessing({ minutesOld: 26 * 60, type: "cable" });
    getBillsPaymentStatus.mockResolvedValue({ status: "pending" });

    await reconcilePendingBills();

    expect(getTopupStatus).not.toHaveBeenCalled();
    expect(getBillsPaymentStatus).toHaveBeenCalledTimes(1);
    const row = await rowOf(txId);
    expect(row.status).toBe("processing");
    expect(row.reconciliation_status).toBe("REQUIRED");
    expect(await balanceOf(walletId)).toBe("500.00");
  });
});

describe("requery bookkeeping", () => {
  beforeEach(() => { sandboxHost = false; });
  afterEach(() => { sandboxHost = true; });
  it("records the attempt and the provider's own words, before interpreting them", async () => {
    const { txId } = await seedProcessing({ minutesOld: 5 });
    getTopupStatus.mockResolvedValue({ status: "pending" });

    await reconcilePendingBills();

    const row = await rowOf(txId);
    expect(Number(row.requery_attempts)).toBe(1);
    expect(row.last_requery_at).toBeTruthy();
    expect(row.provider_status).toBe("pending");
  });

  it("does NOT requery again on the very next sweep", async () => {
    const { txId } = await seedProcessing({ minutesOld: 5 });
    getTopupStatus.mockResolvedValue({ status: "pending" });

    await reconcilePendingBills();
    await reconcilePendingBills();
    await reconcilePendingBills();

    expect(getTopupStatus).toHaveBeenCalledTimes(1);
    expect(Number((await rowOf(txId)).requery_attempts)).toBe(1);
  });

  it("keeps counting once the backoff has elapsed, so 'are we still trying?' has an answer", async () => {
    const { txId } = await seedProcessing({ minutesOld: 5 });
    getTopupStatus.mockResolvedValue({ status: "pending" });

    await reconcilePendingBills();
    await waitOutBackoff(txId);
    await reconcilePendingBills();
    await waitOutBackoff(txId);
    await reconcilePendingBills();

    expect(Number((await rowOf(txId)).requery_attempts)).toBe(3);
  });

  it("never stops asking, however long a row has been stuck", async () => {
    const { txId } = await seedProcessing({ minutesOld: 90 });
    await client.query(
      `UPDATE transactions SET requery_attempts = 40, last_requery_at = now() - interval '7 hours' WHERE id = $1`,
      [txId],
    );
    getTopupStatus.mockResolvedValue({ status: "success" });

    await reconcilePendingBills();

    expect(getTopupStatus).toHaveBeenCalledTimes(1);
    expect((await rowOf(txId)).status).toBe("completed");
  });

  it("does not overwrite the first diagnosis when it re-flags", async () => {
    const { walletId, txId } = await seedProcessing({ minutesOld: 90 });
    getTopupStatus.mockResolvedValue({ status: "pending" });
    await reconcilePendingBills();
    const first = await rowOf(txId);

    getTopupStatus.mockResolvedValue({ status: "404" });
    await waitOutBackoff(txId);
    await reconcilePendingBills();
    const second = await rowOf(txId);

    expect(second.reconciliation_note).toBe(first.reconciliation_note);
    expect(second.provider_status).toBe("404");
    expect(second.status).toBe("processing");
    expect(await balanceOf(walletId)).toBe("500.00");
    expect(await refundRows(txId)).toHaveLength(0);
  });
});

describe("scope", () => {
  it("does not touch a row another provider has claimed", async () => {
    const { walletId, txId } = await seedProcessing({ minutesOld: 90 });
    await client.query(`UPDATE transactions SET bill_provider = 'flutterwave' WHERE id = $1`, [txId]);

    await reconcilePendingBills();

    expect(getTopupStatus).not.toHaveBeenCalled();
    const row = await rowOf(txId);
    expect(row.status).toBe("processing");
    expect(row.reconciliation_status).toBeNull();
    expect(await balanceOf(walletId)).toBe("500.00");
  });

  it("still reconciles legacy rows written before bill_provider existed", async () => {
    const { txId } = await seedProcessing({ minutesOld: 5 });
    await client.query(`UPDATE transactions SET bill_provider = NULL WHERE id = $1`, [txId]);
    getTopupStatus.mockResolvedValue({ status: "success" });

    await reconcilePendingBills();

    expect((await rowOf(txId)).status).toBe("completed");
  });

  it("does not sweep a row younger than the floor", async () => {
    await seedProcessing({ minutesOld: 1 });
    await reconcilePendingBills();
    expect(getTopupStatus).not.toHaveBeenCalled();
  });
});

describe("database-only missing refund repair", () => {
  it("credits a refunded debit even when recovery credentials are unavailable", async () => {
    recoveryEnabled = false;
    const { walletId, txId } = await seedRefundedMissingCredit();

    await reconcilePendingBills();

    expect(getTopupStatus).not.toHaveBeenCalled();
    expect(getBillsPaymentStatus).not.toHaveBeenCalled();
    expect(await balanceOf(walletId)).toBe("600.00");
    expect(await refundDetails(txId)).toEqual([
      {
        amount: "100.00",
        type: "bill_refund",
        direction: "CREDIT",
        to_wallet_id: walletId,
      },
    ]);
  });

  it("is idempotent across sequential sweeps", async () => {
    recoveryEnabled = false;
    const { walletId, txId } = await seedRefundedMissingCredit();

    await reconcilePendingBills();
    await reconcilePendingBills();

    expect(await balanceOf(walletId)).toBe("600.00");
    expect(await refundRows(txId)).toHaveLength(1);
  });

  it("is idempotent across concurrent sweeps", async () => {
    recoveryEnabled = false;
    const { walletId, txId } = await seedRefundedMissingCredit();

    await Promise.all([reconcilePendingBills(), reconcilePendingBills()]);

    expect(await balanceOf(walletId)).toBe("600.00");
    expect(await refundRows(txId)).toHaveLength(1);
  });
});


describe("permanent reference namespace recovery", () => {
  it("requeries the exact stored 24-character reference after the namespace changes", async () => {
    await seedProcessing({
      minutesOld: 5,
      providerReference: "9PAN7Q4K2X90000000000001",
    });
    getTopupStatus.mockResolvedValue({ status: "success" });

    await reconcilePendingBills();

    expect(getTopupStatus).toHaveBeenCalledWith("9PAN7Q4K2X90000000000001");
  });

  it("continues to requery a historical R8 reference exactly", async () => {
    await seedProcessing({
      minutesOld: 5,
      providerReference: "9PAR80000000000001",
    });
    getTopupStatus.mockResolvedValue({ status: "success" });

    await reconcilePendingBills();

    expect(getTopupStatus).toHaveBeenCalledWith("9PAR80000000000001");
  });
});

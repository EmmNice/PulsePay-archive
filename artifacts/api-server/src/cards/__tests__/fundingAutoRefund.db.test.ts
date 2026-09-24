import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

const getCardTransactions = vi.fn();
vi.mock("../../card_provider_adapter", () => ({
  getCardTransactions: (...args: any[]) => getCardTransactions(...args),
}));

const notifyUser = vi.fn(async (..._args: any[]) => ({ ok: true }));
vi.mock("../../notifications/notifyUser", () => ({
  notifyUser: (...args: any[]) => notifyUser(...args),
}));

const logSecurityEvent = vi.fn(async (..._args: any[]) => undefined);
vi.mock("../../securityTelemetry", () => ({
  logSecurityEvent: (...args: any[]) => logSecurityEvent(...args),
}));

const credits: Array<{ walletId: number; amount: number; note: string; type: string }> = [];
let creditShouldThrow = false;
vi.mock("../../storage", () => ({
  storage: {
    getWallet: async (_userId: string) => ({ id: 99, balance: "1000.00" }),
    creditWallet: async (walletId: number, amount: number, note: string, type: string) => {
      if (creditShouldThrow) throw new Error("wallet is locked");
      credits.push({ walletId, amount, note, type });
      return { wallet: { id: walletId, balance: "1000.00" }, transaction: { id: 4242 } };
    },
  },
}));

const { reconcileIndeterminateFundings, recordIndeterminateFunding } = await import(
  "../fundingReconciler.js"
);

const USER = "u1";
const CARD = "card_swerv_1";
const TXN = "swerv_txn_1";

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE card_funding_reconciliation (
      id serial PRIMARY KEY,
      card_id text NOT NULL,
      user_id varchar NOT NULL,
      provider text,
      operation_kind text NOT NULL DEFAULT 'CUSTOMER_FUNDING',
      amount numeric(14,4) NOT NULL,
      currency text NOT NULL,
      amount_ngn numeric(14,2),
      wallet_transaction_id integer,
      observation_card_transaction_id integer,
      source_card_transaction_id integer,
      requested_by varchar,
      pending_fx_spread_ngn numeric(14,2),
      provider_transaction_id text,
      provider_reference text,
      provider_status_at_call text,
      reason_at_call text,
      status text NOT NULL DEFAULT 'PENDING',
      provider_verdict text,
      verdict_reason text,
      attempts integer NOT NULL DEFAULT 0,
      next_attempt_at timestamp NOT NULL DEFAULT now(),
      last_checked_at timestamp,
      last_error text,
      sla_breached_at timestamp,
      security_event_id integer,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now(),
      resolved_at timestamp,
      resolved_by varchar,
      resolution_note text
    );
    CREATE UNIQUE INDEX card_funding_recon_provider_txn_idx
      ON card_funding_reconciliation (provider_transaction_id)
      WHERE provider_transaction_id IS NOT NULL;
  `);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

beforeEach(async () => {
  getCardTransactions.mockReset();
  notifyUser.mockClear();
  logSecurityEvent.mockClear();
  credits.length = 0;
  creditShouldThrow = false;
  delete process.env.CARD_FUNDING_AUTO_REFUND;
  await client.exec(`DELETE FROM card_funding_reconciliation`);
});

afterAll(async () => {
  await client.close();
});

async function funding(over: { providerTransactionId?: string | null } = {}): Promise<number> {
  const created: any = await recordIndeterminateFunding({
    cardId: CARD,
    userId: USER,
    provider: "swerv",
    amount: 500,
    currency: "NGN",
    amountNgn: 500,
    walletTransactionId: 213,
    providerTransactionId:
      "providerTransactionId" in over ? over.providerTransactionId ?? null : TXN,
    providerReference: "ref_1",
    providerStatusAtCall: "PROCESSING",
    reasonAtCall: "the issuer did not state an outcome",
  });
  if (!created) throw new Error("row not recorded");
  const id: number = typeof created === "object" ? Number(created.id) : Number(created);
  await client.exec(`
    UPDATE card_funding_reconciliation
       SET created_at = now() - interval '120 minutes',
           next_attempt_at = now() - interval '1 minute'
     WHERE id = ${id}`);
  return id;
}

async function row(id: number): Promise<any> {
  const r = await client.query(`SELECT * FROM card_funding_reconciliation WHERE id = $1`, [id]);
  return (r.rows as any[])[0];
}

describe("an issuer-FAILED funding is refunded automatically", () => {
  it("credits the wallet ONCE and marks the row REFUNDED", async () => {
    const id = await funding();
    getCardTransactions.mockResolvedValue([{ id: TXN, status: "FAILED", amount: 500, currency: "NGN" }]);

    const summary = await reconcileIndeterminateFundings();

    expect(credits).toHaveLength(1);
    expect(credits[0]!.amount).toBe(500);
    expect(credits[0]!.walletId).toBe(99);
    expect(credits[0]!.type).toBe("reversal");
    expect(credits[0]!.note).toMatch(/failed at issuer/i);

    const r = await row(id);
    expect(r.status).toBe("REFUNDED");
    expect(r.resolved_by).toBe("SYSTEM_AUTO_REFUND");
    expect(r.resolution_note).toMatch(/credited back/i);
    expect(summary.autoRefunded).toBe(1);

    expect(notifyUser).toHaveBeenCalledTimes(1);
    expect(notifyUser.mock.calls[0]![0].body).toMatch(/credited back to your wallet/i);
    const types = logSecurityEvent.mock.calls.map((c: any[]) => c[0]);
    expect(types).toContain("card_funding_refund_required");
    expect(types).toContain("card_funding_auto_refunded");
  });

  it("is IDEMPOTENT — a second sweep credits nothing more", async () => {
    const id = await funding();
    getCardTransactions.mockResolvedValue([{ id: TXN, status: "FAILED", amount: 500, currency: "NGN" }]);

    await reconcileIndeterminateFundings();
    expect(credits).toHaveLength(1);

    await client.exec(`UPDATE card_funding_reconciliation SET next_attempt_at = now() - interval '1 minute' WHERE id = ${id}`);
    await reconcileIndeterminateFundings();

    expect(credits, "a second credit would be a double refund").toHaveLength(1);
    expect((await row(id)).status).toBe("REFUNDED");
  });
});

describe("weaker evidence still waits for a person", () => {
  it("does NOT refund a NOT_FOUND absence — flags it and leaves the money", async () => {
    const id = await funding();
    getCardTransactions.mockResolvedValue([]);

    await reconcileIndeterminateFundings();

    expect(credits, "a NOT_FOUND must never auto-credit").toHaveLength(0);
    const r = await row(id);
    expect(r.status).toBe("REFUND_REQUIRED");
    expect(r.provider_verdict).toBe("NOT_FOUND");
    expect(logSecurityEvent.mock.calls.map((c: any[]) => c[0])).toContain("card_funding_refund_required");
  });

  it("does NOT refund a FAILED matched only on amount and time", async () => {
    const id = await funding({ providerTransactionId: null });
    getCardTransactions.mockResolvedValue([{ id: "some_other_txn", status: "FAILED", amount: 500, currency: "NGN" }]);

    await reconcileIndeterminateFundings();

    expect(credits).toHaveLength(0);
    expect((await row(id)).status).not.toBe("REFUNDED");
  });

  it("does NOT refund while the issuer still reports PROCESSING", async () => {
    const id = await funding();
    getCardTransactions.mockResolvedValue([{ id: TXN, status: "PROCESSING", amount: 500, currency: "NGN" }]);

    await reconcileIndeterminateFundings();

    expect(credits).toHaveLength(0);
    expect((await row(id)).status).not.toBe("REFUNDED");
  });

  it("does NOT refund a funding the issuer says SUCCEEDED", async () => {
    const id = await funding();
    getCardTransactions.mockResolvedValue([{ id: TXN, status: "COMPLETED", amount: 500, currency: "NGN" }]);

    await reconcileIndeterminateFundings();

    expect(credits).toHaveLength(0);
    expect((await row(id)).status).toBe("SETTLED_SUCCESS");
  });
});

describe("when the refund itself fails, the obligation survives", () => {
  it("releases the claim back to REFUND_REQUIRED and records the error", async () => {
    const id = await funding();
    getCardTransactions.mockResolvedValue([{ id: TXN, status: "FAILED", amount: 500, currency: "NGN" }]);
    creditShouldThrow = true;

    await reconcileIndeterminateFundings();

    const r = await row(id);
    expect(r.status).toBe("REFUND_REQUIRED");
    expect(r.last_error).toMatch(/wallet is locked/i);
    expect(logSecurityEvent.mock.calls.map((c: any[]) => c[0])).toContain("card_funding_auto_refund_failed");
  });
});

describe("when the money is already back and only the bookkeeping fails", () => {
  it("does NOT release to REFUND_REQUIRED — that would invite a second refund", async () => {
    const id = await funding();
    getCardTransactions.mockResolvedValue([{ id: TXN, status: "FAILED", amount: 500, currency: "NGN" }]);

    const realUpdate = testDb.update.bind(testDb);
    let broken = false;
    const spy = vi.spyOn(testDb, "update").mockImplementation(((table: any) => {
      const b = realUpdate(table);
      const originalSet = b.set.bind(b);
      (b as any).set = (values: any) => {
        if (!broken && values?.status === "REFUNDED") {
          broken = true;
          return { where: async () => { throw new Error("bookkeeping write failed"); } };
        }
        return originalSet(values);
      };
      return b;
    }) as any);

    try {
      await reconcileIndeterminateFundings();
    } finally {
      spy.mockRestore();
    }

    expect(credits).toHaveLength(1);

    const r = await row(id);
    expect(r.status).not.toBe("REFUND_REQUIRED");
    expect(["REFUNDED", "REFUNDING"]).toContain(r.status);

    const types = logSecurityEvent.mock.calls.map((c: any[]) => c[0]);
    expect(types).toContain("card_funding_auto_refund_bookkeeping_failed");
    const alert = logSecurityEvent.mock.calls.find(
      (c: any[]) => c[0] === "card_funding_auto_refund_bookkeeping_failed",
    )!;
    expect(alert[1].details).toMatch(/HAS BEEN RETURNED/);
    expect(alert[1].details).toMatch(/DO NOT REFUND THIS AGAIN/);
  });
});

describe("the kill switch", () => {
  it("CARD_FUNDING_AUTO_REFUND=false restores the manual-approval behaviour exactly", async () => {
    process.env.CARD_FUNDING_AUTO_REFUND = "false";
    const id = await funding();
    getCardTransactions.mockResolvedValue([{ id: TXN, status: "FAILED", amount: 500, currency: "NGN" }]);

    await reconcileIndeterminateFundings();

    expect(credits).toHaveLength(0);
    const r = await row(id);
    expect(r.status).toBe("REFUND_REQUIRED");
    expect(logSecurityEvent.mock.calls.map((c: any[]) => c[0])).toContain("card_funding_refund_required");
  });

  it("defaults to ON when the variable is unset", async () => {
    const id = await funding();
    getCardTransactions.mockResolvedValue([{ id: TXN, status: "FAILED", amount: 500, currency: "NGN" }]);

    await reconcileIndeterminateFundings();

    expect(credits).toHaveLength(1);
    expect((await row(id)).status).toBe("REFUNDED");
  });
});

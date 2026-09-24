import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

process.env.VTPASS_API_KEY = "test-api-key";
process.env.VTPASS_PUBLIC_KEY = "PK_test";
process.env.VTPASS_SECRET_KEY = "SK_test";
process.env.VTPASS_BASE_URL = "https://sandbox.vtpass.com";

const schema = await import("@workspace/db");
const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

const vtpassBills = await import("../vtpass-bills");
const { realMargin } = await import("../billProviderCost");
const { invalidateVtpassCatalogue } = await import("../billers/vtpassCatalogue");

type StubReply = { status?: number; body?: unknown; throws?: "timeout" | "network" };
let payQueue: StubReply[] = [];
let requeryQueue: StubReply[] = [];
let variationsQueue: StubReply[] = [];
let verifyQueue: StubReply[] = [];
let payCalls: Array<Record<string, unknown>> = [];
let requeryCalls: string[] = [];

const delivered = (over: Record<string, unknown> = {}) => ({
  code: "000",
  response_description: "TRANSACTION SUCCESSFUL",
  content: {
    transactions: {
      status: "delivered",
      product_name: "MTN Airtime VTU",
      amount: "20",
      commission: 0.7,
      total_amount: 19.3,
      commission_details: { rate: "3.50", rate_type: "percent" },
      ...over,
    },
  },
});

const bodyOf = (init: RequestInit | undefined): Record<string, unknown> =>
  init?.body ? JSON.parse(String(init.body)) : {};

beforeAll(async () => {
  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    const href = String(url);
    const isPay = href.includes("/api/pay");
    const isVariations = href.includes("/api/service-variations");
    const isVerify = href.includes("/api/merchant-verify");

    const queue = isPay ? payQueue : isVariations ? variationsQueue : isVerify ? verifyQueue : requeryQueue;
    if (isPay) payCalls.push(bodyOf(init));
    else if (!isVariations && !isVerify) requeryCalls.push(String(bodyOf(init).request_id ?? ""));

    const next = queue.shift() ?? { status: 200, body: delivered() };
    if (next.throws === "timeout") {
      const err = new Error("aborted");
      err.name = "AbortError";
      throw err;
    }
    if (next.throws === "network") throw new Error("ECONNRESET");
    return new Response(JSON.stringify(next.body ?? {}), { status: next.status ?? 200 });
  });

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
    CREATE UNIQUE INDEX uniq_bill_refund_ref
      ON transactions (gateway_transaction_reference)
      WHERE gateway_transaction_reference LIKE 'REFUND-%';
    CREATE TABLE bank_controls (
      id         serial PRIMARY KEY,
      key        text NOT NULL UNIQUE,
      value      text,
      updated_at timestamp DEFAULT now()
    );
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
});

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  payQueue = [];
  requeryQueue = [];
  variationsQueue = [];
  verifyQueue = [];
  payCalls = [];
  requeryCalls = [];
  invalidateVtpassCatalogue();
  await client.exec(`
    DELETE FROM platform_revenue; DELETE FROM transactions; DELETE FROM wallets;
    DELETE FROM bank_controls;
    ALTER SEQUENCE transactions_id_seq RESTART WITH 1;
    ALTER SEQUENCE wallets_id_seq RESTART WITH 1;
    INSERT INTO bank_controls (key, value) VALUES
      ('bills_product_map_vtpass', '{"data":{"mtn:1001":"mtn-data:mtn-1gb-1000"}}');
  `);
});

async function seedDebited(opts: { amount: string; type?: string; balance?: string }) {
  const w = await client.query<{ id: number }>(
    `INSERT INTO wallets (user_id, balance) VALUES ('u-1', $1) RETURNING id`,
    [opts.balance ?? "5000.00"],
  );
  const walletId = w.rows[0]!.id;
  const t = await client.query<{ id: number }>(
    `INSERT INTO transactions (from_wallet_id, amount, type, status, direction, note)
       VALUES ($1, $2, $3, 'completed', 'DEBIT', 'Airtime') RETURNING id`,
    [walletId, opts.amount, opts.type ?? "airtime"],
  );
  return { walletId, txId: t.rows[0]!.id };
}

const opts = (over: Partial<vtpassBillsOpts> = {}): vtpassBillsOpts =>
  ({
    kind: "airtime",
    transactionId: 1,
    productKey: "mtn",
    customerId: "08011111111",
    amount: 20,
    walletId: 1,
    refundAmount: 19,
    refundNote: "Refund: airtime failed",
    needsValidation: false,
    ...over,
  }) as vtpassBillsOpts;
type vtpassBillsOpts = Parameters<typeof vtpassBills.deliverBill>[0];

const rowOf = async (txId: number) =>
  (
    await client.query<{
      status: string;
      gateway_transaction_reference: string | null;
      bill_provider: string | null;
    }>(`SELECT status, gateway_transaction_reference, bill_provider FROM transactions WHERE id = $1`, [txId])
  ).rows[0]!;

async function waitOutBackoff(txId: number): Promise<void> {
  await client.query(
    `UPDATE transactions SET last_requery_at = last_requery_at - interval '7 hours' WHERE id = $1`,
    [txId],
  );
}

const reconRowOf = async (txId: number) =>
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
    await client.query(
      `SELECT id FROM transactions WHERE gateway_transaction_reference = $1 AND type = 'bill_refund'`,
      [`REFUND-${txId}`],
    )
  ).rows;

describe("success", () => {
  it("delivers, completes the row and records the real cost", async () => {
    const { walletId, txId } = await seedDebited({ amount: "19.00" });
    payQueue = [{ body: delivered() }];

    const r = await vtpassBills.deliverBill(opts({ transactionId: txId, walletId, refundAmount: 19 }));

    expect(r.status).toBe("delivered");
    const row = await rowOf(txId);
    expect(row.status).toBe("completed");
    expect(row.bill_provider).toBe("vtpass");
    expect(row.gateway_transaction_reference).toMatch(/^\d{12}VTA0*\d+$/);

    const rev = await client.query<{ type: string; wholesale_cost: string; net_margin: string }>(
      `SELECT type, wholesale_cost, net_margin FROM platform_revenue WHERE reference_id = $1`,
      [String(txId)],
    );
    expect(rev.rows).toHaveLength(1);
    expect(rev.rows[0]!.type).toBe("bill_provider_cost");
    expect(Number(rev.rows[0]!.wholesale_cost)).toBe(19.3);
    expect(Number(rev.rows[0]!.net_margin)).toBeCloseTo(-0.3, 2);
  });

  it("records a positive margin when the provider's rate is good", async () => {
    const { walletId, txId } = await seedDebited({ amount: "1000.00", type: "data" });
    payQueue = [{ body: delivered({ amount: "1000", commission: 40, total_amount: 960 }) }];

    await vtpassBills.deliverBill(
      opts({ kind: "data", transactionId: txId, walletId, productKey: "mtn:1001", refundAmount: 1000, amount: 1000 }),
    );

    const rev = await client.query<{ net_margin: string }>(
      `SELECT net_margin FROM platform_revenue WHERE reference_id = $1`,
      [String(txId)],
    );
    expect(Number(rev.rows[0]!.net_margin)).toBe(40);
  });

  it("refunds nothing and leaves the balance alone", async () => {
    const { walletId, txId } = await seedDebited({ amount: "19.00", balance: "500.00" });
    payQueue = [{ body: delivered() }];
    await vtpassBills.deliverBill(opts({ transactionId: txId, walletId }));
    expect(await balanceOf(walletId)).toBe("500.00");
    expect(await refundRows(txId)).toHaveLength(0);
  });

  it("sends data on billersCode with its variation code, and no amount", async () => {
    const { walletId, txId } = await seedDebited({ amount: "1000.00", type: "data" });
    payQueue = [{ body: delivered() }];
    await vtpassBills.deliverBill(
      opts({ kind: "data", transactionId: txId, walletId, productKey: "mtn:1001", customerId: "08031234567" }),
    );
    expect(payCalls[0]).toMatchObject({
      serviceID: "mtn-data",
      variation_code: "mtn-1gb-1000",
      billersCode: "08031234567",
      phone: "08031234567",
    });
    expect(payCalls[0]).not.toHaveProperty("amount");
  });

  it("sends airtime with an amount and the defaulted service id", async () => {
    const { walletId, txId } = await seedDebited({ amount: "19.00" });
    payQueue = [{ body: delivered() }];
    await vtpassBills.deliverBill(opts({ transactionId: txId, walletId, productKey: "9mobile", amount: 20 }));
    expect(payCalls[0]).toMatchObject({ serviceID: "etisalat", amount: 20, phone: "08011111111" });
  });
});

describe("write-ahead: the reference exists before the call", () => {
  it("has already persisted the request id by the time pay is invoked", async () => {
    const { walletId, txId } = await seedDebited({ amount: "19.00" });
    let refAtCallTime: string | null = null;
    payQueue = [{ body: delivered() }];
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      refAtCallTime = (await rowOf(txId)).gateway_transaction_reference;
      return realFetch(url, init);
    });

    await vtpassBills.deliverBill(opts({ transactionId: txId, walletId }));

    expect(refAtCallTime, "the reference was not committed before the HTTP call").toMatch(/^\d{12}VTA/);
    vi.stubGlobal("fetch", realFetch);
  });

  it("keeps a requeryable reference when the call never returns", async () => {
    const { walletId, txId } = await seedDebited({ amount: "19.00" });
    payQueue = [{ throws: "timeout" }];
    const r = await vtpassBills.deliverBill(opts({ transactionId: txId, walletId }));
    expect(r.status).toBe("pending");
    const row = await rowOf(txId);
    expect(row.status).toBe("processing");
    expect(row.gateway_transaction_reference).toMatch(/^\d{12}VTA/);
    expect(row.bill_provider).toBe("vtpass");
  });
});

describe("duplicate: a second attempt asks, it never pays again", () => {
  it("requeries the existing reference instead of minting a new one", async () => {
    const { walletId, txId } = await seedDebited({ amount: "19.00" });
    payQueue = [{ throws: "timeout" }];
    await vtpassBills.deliverBill(opts({ transactionId: txId, walletId }));
    const firstRef = (await rowOf(txId)).gateway_transaction_reference!;
    expect(payCalls).toHaveLength(1);

    requeryQueue = [{ body: delivered() }];
    const r = await vtpassBills.deliverBill(opts({ transactionId: txId, walletId }));

    expect(payCalls, "a second pay() would be a second purchase").toHaveLength(1);
    expect(requeryCalls).toEqual([firstRef]);
    expect(r.status).toBe("delivered");
    expect((await rowOf(txId)).gateway_transaction_reference).toBe(firstRef);
  });

  it("stays pending when the requery on a duplicate is itself inconclusive", async () => {
    const { walletId, txId } = await seedDebited({ amount: "19.00" });
    payQueue = [{ throws: "timeout" }];
    await vtpassBills.deliverBill(opts({ transactionId: txId, walletId }));
    requeryQueue = [{ body: { code: "099" } }];
    const r = await vtpassBills.deliverBill(opts({ transactionId: txId, walletId }));
    expect(r.status).toBe("pending");
    expect(await refundRows(txId)).toHaveLength(0);
    expect(payCalls).toHaveLength(1);
  });

  it("refuses to touch a row another provider already owns", async () => {
    const { walletId, txId } = await seedDebited({ amount: "19.00" });
    await client.query(
      `UPDATE transactions SET bill_provider = 'psb', gateway_transaction_reference = '9PA000000000000001' WHERE id = $1`,
      [txId],
    );
    const r = await vtpassBills.deliverBill(opts({ transactionId: txId, walletId }));
    expect(r.status).toBe("pending");
    expect(payCalls).toHaveLength(0);
    expect(await refundRows(txId)).toHaveLength(0);
    expect((await rowOf(txId)).gateway_transaction_reference).toBe("9PA000000000000001");
  });

  it("treats code 014 as evidence of an accepted request, not as a failure", async () => {
    const { walletId, txId } = await seedDebited({ amount: "19.00" });
    payQueue = [{ body: { code: "014", response_description: "REQUEST ID ALREADY EXIST" } }];
    const r = await vtpassBills.deliverBill(opts({ transactionId: txId, walletId }));
    expect(r.status).toBe("pending");
    expect(await refundRows(txId)).toHaveLength(0);
    expect((await rowOf(txId)).status).toBe("processing");
  });

  it("treats code 019 the same way", async () => {
    const { walletId, txId } = await seedDebited({ amount: "19.00" });
    payQueue = [{ body: { code: "019" } }];
    const r = await vtpassBills.deliverBill(opts({ transactionId: txId, walletId }));
    expect(r.status).toBe("pending");
    expect(await refundRows(txId)).toHaveLength(0);
  });
});

describe("pending and indeterminate never move money", () => {
  it.each([
    ["099 processing", { code: "099" }],
    ["089 previous request processing", { code: "089" }],
    ["000 with a pending status", delivered({ status: "pending" })],
    ["000 with an initiated status", delivered({ status: "initiated" })],
    ["an unreadable body", { nonsense: true }],
    ["an unknown code", { code: "777" }],
  ])("parks %s as processing without refunding", async (_label, body) => {
    const { walletId, txId } = await seedDebited({ amount: "19.00", balance: "500.00" });
    payQueue = [{ body }];
    const r = await vtpassBills.deliverBill(opts({ transactionId: txId, walletId }));
    expect(r.status).toBe("pending");
    expect((await rowOf(txId)).status).toBe("processing");
    expect(await refundRows(txId)).toHaveLength(0);
    expect(await balanceOf(walletId)).toBe("500.00");
  });

  it("parks a network failure too, because silence is not a verdict", async () => {
    const { walletId, txId } = await seedDebited({ amount: "19.00", balance: "500.00" });
    payQueue = [{ throws: "network" }];
    const r = await vtpassBills.deliverBill(opts({ transactionId: txId, walletId }));
    expect(r.status).toBe("pending");
    expect(await balanceOf(walletId)).toBe("500.00");
  });

  it("records no cost for a vend that has not been confirmed", async () => {
    const { walletId, txId } = await seedDebited({ amount: "19.00" });
    payQueue = [{ body: { code: "099" } }];
    await vtpassBills.deliverBill(opts({ transactionId: txId, walletId }));
    expect((await client.query(`SELECT id FROM platform_revenue`)).rows).toHaveLength(0);
  });
});

describe("failure refunds exactly once", () => {
  it("refunds on a stated failure and marks the row refunded", async () => {
    const { walletId, txId } = await seedDebited({ amount: "19.00", balance: "500.00" });
    payQueue = [{ body: { code: "016", response_description: "TRANSACTION FAILED" } }];
    const r = await vtpassBills.deliverBill(opts({ transactionId: txId, walletId, refundAmount: 19 }));
    expect(r.status).toBe("refunded");
    expect((await rowOf(txId)).status).toBe("refunded");
    expect(await balanceOf(walletId)).toBe("519.00");
    expect(await refundRows(txId)).toHaveLength(1);
  });

  it("refunds on 091, where the provider says we were not charged", async () => {
    const { walletId, txId } = await seedDebited({ amount: "19.00", balance: "500.00" });
    payQueue = [{ body: { code: "091" } }];
    expect((await vtpassBills.deliverBill(opts({ transactionId: txId, walletId }))).status).toBe("refunded");
    expect(await balanceOf(walletId)).toBe("519.00");
  });

  it("cannot double-credit when delivery is somehow attempted twice", async () => {
    const { walletId, txId } = await seedDebited({ amount: "19.00", balance: "500.00" });
    payQueue = [{ body: { code: "016" } }];
    await vtpassBills.deliverBill(opts({ transactionId: txId, walletId }));
    await client.query(`UPDATE transactions SET bill_provider = NULL, status = 'completed' WHERE id = $1`, [txId]);
    payQueue = [{ body: { code: "016" } }];
    await vtpassBills.deliverBill(opts({ transactionId: txId, walletId }));
    expect(await refundRows(txId)).toHaveLength(1);
    expect(await balanceOf(walletId)).toBe("519.00");
  });

  it("explains an amount-limit refusal in the customer's terms", async () => {
    const { walletId, txId } = await seedDebited({ amount: "19.00" });
    payQueue = [{ body: { code: "013" } }];
    const r = await vtpassBills.deliverBill(opts({ transactionId: txId, walletId }));
    expect(r.status).toBe("refunded");
    expect(r.message).toMatch(/below the minimum/i);
  });
});

describe("a rejected request hands the row back to the chain", () => {
  it.each([
    ["018 low wallet balance", "018"],
    ["028 product not whitelisted", "028"],
    ["027 IP not whitelisted", "027"],
    ["087 invalid credentials", "087"],
  ])("releases the claim on %s so the next provider can serve", async (_label, code) => {
    const { walletId, txId } = await seedDebited({ amount: "19.00", balance: "500.00" });
    payQueue = [{ body: { code } }];
    const r = await vtpassBills.deliverBill(opts({ transactionId: txId, walletId }));

    expect(r.status).toBe("unconfigured");
    const row = await rowOf(txId);
    expect(row.bill_provider, "the claim must be released").toBeNull();
    expect(row.gateway_transaction_reference, "the reference must be cleared").toBeNull();
    expect(await balanceOf(walletId)).toBe("500.00");
    expect(await refundRows(txId)).toHaveLength(0);
  });

  it("leaves a released row claimable by the next attempt", async () => {
    const { walletId, txId } = await seedDebited({ amount: "19.00" });
    payQueue = [{ body: { code: "018" } }, { body: delivered() }];
    await vtpassBills.deliverBill(opts({ transactionId: txId, walletId }));
    const second = await vtpassBills.deliverBill(opts({ transactionId: txId, walletId }));
    expect(second.status).toBe("delivered");
    expect(payCalls).toHaveLength(2);
  });
});

describe("electricity", () => {
  it("vends against the meter, with the meter type as the variation and a real amount", async () => {
    const { walletId, txId } = await seedDebited({ amount: "5000.00", type: "electricity" });
    payQueue = [{ body: delivered({ amount: "5000", total_amount: 4950, purchased_code: "Token : 1234-5678-9012-3456" }) }];

    const r = await vtpassBills.deliverBill(
      opts({
        kind: "electricity" as any,
        transactionId: txId,
        walletId,
        productKey: "ikeja-electric:prepaid",
        customerId: "1111111111111",
        amount: 5000,
        refundAmount: 5000,
      }),
    );

    expect(r.status).toBe("delivered");
    expect(payCalls[0]).toMatchObject({
      serviceID: "ikeja-electric",
      billersCode: "1111111111111",
      variation_code: "prepaid",
      amount: 5000,
    });
    expect(r.token).toBe("1234-5678-9012-3456");
  });

  it("sends postpaid when the product key says postpaid", async () => {
    const { walletId, txId } = await seedDebited({ amount: "5000.00", type: "electricity" });
    payQueue = [{ body: delivered() }];
    await vtpassBills.deliverBill(
      opts({ kind: "electricity" as any, transactionId: txId, walletId, productKey: "eko-electric:postpaid", amount: 5000 }),
    );
    expect(payCalls[0]).toMatchObject({ serviceID: "eko-electric", variation_code: "postpaid" });
  });

  it("falls through for a disco VTpass does not carry", async () => {
    const { walletId, txId } = await seedDebited({ amount: "5000.00", type: "electricity" });
    const r = await vtpassBills.deliverBill(
      opts({ kind: "electricity" as any, transactionId: txId, walletId, productKey: "atlantic-power:prepaid", amount: 5000 }),
    );
    expect(r.status).toBe("unconfigured");
    expect(payCalls).toHaveLength(0);
    expect((await rowOf(txId)).bill_provider).toBeNull();
  });
});

describe("cable, and the cross-provider price guard", () => {
  const dstvVariations = {
    response_description: "000",
    content: {
      ServiceName: "DSTV Subscription",
      serviceID: "dstv",
      variations: [
        { variation_code: "dstv79", name: "DStv Compact N7900", variation_amount: "7900.00", fixedPrice: "Yes" },
        { variation_code: "dstv7", name: "DStv Compact Plus N12,400", variation_amount: "12400.00", fixedPrice: "Yes" },
      ],
    },
  };

  beforeEach(() => {
    variationsQueue = [{ body: dstvVariations }];
  });

  it("resolves the bouquet from the MAPPED code, not from the amount debited", async () => {
    const { walletId, txId } = await seedDebited({ amount: "7900.00", type: "cable" });
    payQueue = [{ body: delivered({ amount: "7900", commission: 118.5, total_amount: 7781.5 }) }];

    const r = await vtpassBills.deliverBill(
      opts({
        kind: "cable" as any,
        transactionId: txId,
        walletId,
        productKey: "dstv:compact",
        customerId: "1212121212",
        amount: 7900,
        refundAmount: 7900,
        itemId: "dstv79",
      }),
    );

    expect(r.status).toBe("delivered");
    expect(payCalls[0]).toMatchObject({
      serviceID: "dstv",
      billersCode: "1212121212",
      variation_code: "dstv79",
      subscription_type: "change",
    });
    expect(payCalls[0]).not.toHaveProperty("amount");
  });

  it("REFUSES to vend an UNMAPPED cable product, whatever the amount", async () => {
    const { walletId, txId } = await seedDebited({ amount: "8500.00", type: "cable" });
    const r = await vtpassBills.deliverBill(
      opts({
        kind: "cable" as any,
        transactionId: txId,
        walletId,
        productKey: "dstv:compact",
        customerId: "1212121212",
        amount: 8500,
        refundAmount: 8500,
      }),
    );
    expect(r.status).toBe("unconfigured");
    expect(payCalls, "nothing may be vended on a price mismatch").toHaveLength(0);
    expect((await rowOf(txId)).bill_provider).toBeNull();
  });

  it("honours the legacy admin product map when no itemId is supplied", async () => {
    await client.query(`UPDATE bank_controls SET value = $1 WHERE key = 'bills_product_map_vtpass'`, [
      '{"cable":{"dstv:compact":"dstv:dstv7"}}',
    ]);
    const { walletId, txId } = await seedDebited({ amount: "12400.00", type: "cable" });
    payQueue = [{ body: delivered() }];
    await vtpassBills.deliverBill(
      opts({ kind: "cable" as any, transactionId: txId, walletId, productKey: "dstv:compact", customerId: "1212121212", amount: 12400, refundAmount: 12400 }),
    );
    expect(payCalls[0]).toMatchObject({ serviceID: "dstv", variation_code: "dstv7" });
  });

  it("falls through when VTpass's catalogue cannot be read at all", async () => {
    variationsQueue = [{ body: { code: "083" } }];
    const { walletId, txId } = await seedDebited({ amount: "7900.00", type: "cable" });
    const r = await vtpassBills.deliverBill(
      opts({ kind: "cable" as any, transactionId: txId, walletId, productKey: "dstv:compact", customerId: "1212121212", amount: 7900, refundAmount: 7900, itemId: "dstv79" }),
    );
    expect(r.status).toBe("unconfigured");
    expect(payCalls).toHaveLength(0);
  });

  it("serves GOtv from the same path", async () => {
    variationsQueue = [{
      body: { content: { variations: [{ variation_code: "gotv-jinja", name: "GOtv Jinja", variation_amount: "3900.00", fixedPrice: "Yes" }] } },
    }];
    const { walletId, txId } = await seedDebited({ amount: "3900.00", type: "cable" });
    payQueue = [{ body: delivered() }];
    await vtpassBills.deliverBill(
      opts({ kind: "cable" as any, transactionId: txId, walletId, productKey: "gotv:jinja", customerId: "1212121212", amount: 3900, refundAmount: 3900, itemId: "gotv-jinja" }),
    );
    expect(payCalls[0]).toMatchObject({ serviceID: "gotv", variation_code: "gotv-jinja" });
  });
});

describe("a curated cable mapping is vended on margin, not on price equality", () => {
  const dstvVariations = {
    response_description: "000",
    content: {
      ServiceName: "DSTV Subscription",
      serviceID: "dstv",
      variations: [
        { variation_code: "dstv79", name: "DStv Compact N7900", variation_amount: "7900.00", fixedPrice: "Yes" },
        { variation_code: "dstv7", name: "DStv Compact Plus N12,400", variation_amount: "12400.00", fixedPrice: "Yes" },
      ],
    },
  };

  beforeEach(() => {
    variationsQueue = [{ body: dstvVariations }];
  });

  it("VENDS the mapped bouquet when we collected MORE than VTpass charges", async () => {
    const { walletId, txId } = await seedDebited({ amount: "19000.00", type: "cable" });
    payQueue = [{ body: delivered({ amount: "7900", commission: 118.5, total_amount: 7781.5 }) }];

    const r = await vtpassBills.deliverBill(
      opts({
        kind: "cable" as any,
        transactionId: txId,
        walletId,
        productKey: "dstv:compact",
        customerId: "1212121212",
        amount: 19000,
        refundAmount: 19000,
        itemId: "dstv79",
      }),
    );

    expect(r.status).toBe("delivered");
    expect(payCalls[0]).toMatchObject({
      serviceID: "dstv",
      variation_code: "dstv79",
      subscription_type: "change",
    });
  });

  it("REFUSES when the mapped bouquet costs MORE than we collected", async () => {
    const { walletId, txId } = await seedDebited({ amount: "7900.00", type: "cable" });

    const r = await vtpassBills.deliverBill(
      opts({
        kind: "cable" as any,
        transactionId: txId,
        walletId,
        productKey: "dstv:compact",
        customerId: "1212121212",
        amount: 7900,
        refundAmount: 7900,
        itemId: "dstv7",
      }),
    );

    expect(r.status).toBe("unconfigured");
    expect(payCalls, "nothing may be vended below cost").toHaveLength(0);
    expect((await rowOf(txId)).bill_provider).toBeNull();
  });

  it("accepts a fully qualified serviceID:variation_code too", async () => {
    const { walletId, txId } = await seedDebited({ amount: "19000.00", type: "cable" });
    payQueue = [{ body: delivered() }];
    await vtpassBills.deliverBill(
      opts({
        kind: "cable" as any, transactionId: txId, walletId, productKey: "dstv:compact",
        customerId: "1212121212", amount: 19000, refundAmount: 19000, itemId: "dstv:dstv79",
      }),
    );
    expect(payCalls[0]).toMatchObject({ serviceID: "dstv", variation_code: "dstv79" });
  });

  it("refuses an UNMAPPED product outright, price notwithstanding", async () => {
    const { walletId, txId } = await seedDebited({ amount: "19000.00", type: "cable" });
    const r = await vtpassBills.deliverBill(
      opts({
        kind: "cable" as any, transactionId: txId, walletId, productKey: "dstv:compact",
        customerId: "1212121212", amount: 19000, refundAmount: 19000,
      }),
    );
    expect(r.status).toBe("unconfigured");
    expect(payCalls).toHaveLength(0);
  });
});

describe("broadband rides on the data kind, not a new one", () => {
  it("serves Smile through the data path", async () => {
    await client.query(`UPDATE bank_controls SET value = $1 WHERE key = 'bills_product_map_vtpass'`, [
      '{"data":{"smile:2gb":"smile-direct:smile-2gb"}}',
    ]);
    const { walletId, txId } = await seedDebited({ amount: "2000.00", type: "data" });
    payQueue = [{ body: delivered() }];
    const r = await vtpassBills.deliverBill(
      opts({ kind: "data", transactionId: txId, walletId, productKey: "smile:2gb", customerId: "08031234567", amount: 2000, refundAmount: 2000 }),
    );
    expect(r.status).toBe("delivered");
    expect(payCalls[0]).toMatchObject({ serviceID: "smile-direct", variation_code: "smile-2gb", billersCode: "08031234567" });
  });
});

describe("scope", () => {

  it("reports an unmapped data plan unconfigured rather than guessing a bundle", async () => {
    const { walletId, txId } = await seedDebited({ amount: "1000.00", type: "data" });
    const r = await vtpassBills.deliverBill(
      opts({ kind: "data", transactionId: txId, walletId, productKey: "mtn:not-mapped" }),
    );
    expect(r.status).toBe("unconfigured");
    expect(payCalls).toHaveLength(0);
  });

  it("treats a half-written data mapping as unmapped", async () => {
    await client.query(`UPDATE bank_controls SET value = $1 WHERE key = 'bills_product_map_vtpass'`, [
      '{"data":{"mtn:1001":"mtn-data"}}',
    ]);
    const { walletId, txId } = await seedDebited({ amount: "1000.00", type: "data" });
    const r = await vtpassBills.deliverBill(
      opts({ kind: "data", transactionId: txId, walletId, productKey: "mtn:1001" }),
    );
    expect(r.status).toBe("unconfigured");
    expect(payCalls).toHaveLength(0);
  });

  it("disables itself on an unreadable product map rather than partly guessing", async () => {
    await client.query(`UPDATE bank_controls SET value = 'not json' WHERE key = 'bills_product_map_vtpass'`);
    const { walletId, txId } = await seedDebited({ amount: "1000.00", type: "data" });
    expect(
      (await vtpassBills.deliverBill(opts({ kind: "data", transactionId: txId, walletId, productKey: "mtn:1001" })))
        .status,
    ).toBe("unconfigured");
  });
});

describe("the reconciler resolves what delivery could not", () => {
  const age = (txId: number, minutes: number) =>
    client.query(`UPDATE transactions SET created_at = now() - ($2 || ' minutes')::interval WHERE id = $1`, [
      txId,
      String(minutes),
    ]);

  it("completes a vend the requery confirms, and records its cost", async () => {
    const { walletId, txId } = await seedDebited({ amount: "19.00" });
    payQueue = [{ throws: "timeout" }];
    await vtpassBills.deliverBill(opts({ transactionId: txId, walletId }));
    await age(txId, 5);

    requeryQueue = [{ body: delivered() }];
    await vtpassBills.reconcilePendingBills();

    expect((await rowOf(txId)).status).toBe("completed");
    expect((await client.query(`SELECT id FROM platform_revenue WHERE reference_id = $1`, [String(txId)])).rows)
      .toHaveLength(1);
  });

  it("refunds a vend the requery says failed", async () => {
    const { walletId, txId } = await seedDebited({ amount: "19.00", balance: "500.00" });
    payQueue = [{ throws: "timeout" }];
    await vtpassBills.deliverBill(opts({ transactionId: txId, walletId }));
    await age(txId, 5);

    requeryQueue = [{ body: { code: "016" } }];
    await vtpassBills.reconcilePendingBills();

    expect((await rowOf(txId)).status).toBe("refunded");
    expect(await balanceOf(walletId)).toBe("519.00");
    expect(await refundRows(txId)).toHaveLength(1);
  });

  it("requeries the STORED reference, never a recomputed one", async () => {
    const { walletId, txId } = await seedDebited({ amount: "19.00" });
    payQueue = [{ throws: "timeout" }];
    await vtpassBills.deliverBill(opts({ transactionId: txId, walletId }));
    const stored = (await rowOf(txId)).gateway_transaction_reference!;
    await age(txId, 5);

    requeryQueue = [{ body: delivered() }];
    await vtpassBills.reconcilePendingBills();
    expect(requeryCalls).toEqual([stored]);
  });

  it("leaves an indeterminate answer alone, within the deadline", async () => {
    const { walletId, txId } = await seedDebited({ amount: "19.00", balance: "500.00" });
    payQueue = [{ throws: "timeout" }];
    await vtpassBills.deliverBill(opts({ transactionId: txId, walletId }));
    await age(txId, 5);

    requeryQueue = [{ body: { code: "099" } }];
    await vtpassBills.reconcilePendingBills();

    expect((await rowOf(txId)).status).toBe("processing");
    expect(await balanceOf(walletId)).toBe("500.00");
  });

  it("does not refund on 015 either, even though we never got a confirmation", async () => {
    const { walletId, txId } = await seedDebited({ amount: "19.00", balance: "500.00" });
    payQueue = [{ throws: "timeout" }];
    await vtpassBills.deliverBill(opts({ transactionId: txId, walletId }));
    await age(txId, 5);
    requeryQueue = [{ body: { code: "015" } }];
    await vtpassBills.reconcilePendingBills();
    expect((await rowOf(txId)).status).toBe("processing");
    expect(await balanceOf(walletId)).toBe("500.00");
  });

  it("escalates a stuck row past its deadline WITHOUT refunding it", async () => {
    const { walletId, txId } = await seedDebited({ amount: "19.00", balance: "500.00" });
    payQueue = [{ throws: "timeout" }];
    await vtpassBills.deliverBill(opts({ transactionId: txId, walletId }));
    await age(txId, 60);

    requeryQueue = [{ body: { code: "099" } }];
    await vtpassBills.reconcilePendingBills();

    const row = await reconRowOf(txId);
    expect(row.status).toBe("processing");
    expect(await balanceOf(walletId)).toBe("500.00");
    expect(await refundRows(txId)).toHaveLength(0);
    expect(row.reconciliation_status).toBe("REQUIRED");
    expect(row.reconciliation_note).toMatch(/confirm with VTpass before refunding/i);
    expect(row.provider_status).toBe("code 099 — outcome unknown, requery");
  });

  it("does not re-flag or overwrite the first diagnosis on a later pass", async () => {
    const { walletId, txId } = await seedDebited({ amount: "19.00", balance: "500.00" });
    payQueue = [{ throws: "timeout" }];
    await vtpassBills.deliverBill(opts({ transactionId: txId, walletId }));
    await age(txId, 60);

    requeryQueue = [{ body: { code: "099" } }];
    await vtpassBills.reconcilePendingBills();
    const first = await reconRowOf(txId);

    await age(txId, 90);
    await waitOutBackoff(txId);
    requeryQueue = [{ body: { code: "015" } }];
    await vtpassBills.reconcilePendingBills();
    const second = await reconRowOf(txId);

    expect(second.reconciliation_note).toBe(first.reconciliation_note);
    expect(second.status).toBe("processing");
    expect(await balanceOf(walletId)).toBe("500.00");
    expect(Number(second.requery_attempts)).toBeGreaterThan(Number(first.requery_attempts));
  });

  it("records every requery on the row, including ones that resolve nothing", async () => {
    const { walletId, txId } = await seedDebited({ amount: "19.00", balance: "500.00" });
    payQueue = [{ throws: "timeout" }];
    await vtpassBills.deliverBill(opts({ transactionId: txId, walletId }));

    await age(txId, 5);
    requeryQueue = [{ body: { code: "099" } }];
    await vtpassBills.reconcilePendingBills();
    const one = await reconRowOf(txId);
    expect(Number(one.requery_attempts)).toBe(1);
    expect(one.last_requery_at).toBeTruthy();
    expect(one.provider_status).toBe("code 099 — outcome unknown, requery");
    expect(one.reconciliation_status).toBeNull();
    expect(await balanceOf(walletId)).toBe("500.00");

    await age(txId, 6);
    requeryQueue = [{ body: { code: "099" } }];
    await vtpassBills.reconcilePendingBills();
    expect(Number((await reconRowOf(txId)).requery_attempts)).toBe(1);

    await waitOutBackoff(txId);
    requeryQueue = [{ body: { code: "099" } }];
    await vtpassBills.reconcilePendingBills();
    expect(Number((await reconRowOf(txId)).requery_attempts)).toBe(2);
  });

  it("still refunds immediately when VTpass states a failure after the deadline", async () => {
    const { walletId, txId } = await seedDebited({ amount: "19.00", balance: "500.00" });
    payQueue = [{ throws: "timeout" }];
    await vtpassBills.deliverBill(opts({ transactionId: txId, walletId }));
    await age(txId, 60);

    requeryQueue = [{ body: { code: "016" } }];
    await vtpassBills.reconcilePendingBills();

    const row = await reconRowOf(txId);
    expect(row.status).toBe("refunded");
    expect(await balanceOf(walletId)).toBe("519.00");
    expect(row.reconciliation_status).toBeNull();
  });

  it("ignores rows belonging to another provider", async () => {
    const { txId } = await seedDebited({ amount: "19.00" });
    await client.query(
      `UPDATE transactions SET status = 'processing', bill_provider = 'psb',
              gateway_transaction_reference = '9PA000000000000001',
              created_at = now() - interval '90 minutes' WHERE id = $1`,
      [txId],
    );
    await vtpassBills.reconcilePendingBills();
    expect(requeryCalls).toHaveLength(0);
    expect((await rowOf(txId)).status).toBe("processing");
  });

  it("does not sweep a row that is younger than the floor", async () => {
    const { walletId, txId } = await seedDebited({ amount: "19.00" });
    payQueue = [{ throws: "timeout" }];
    await vtpassBills.deliverBill(opts({ transactionId: txId, walletId }));
    await vtpassBills.reconcilePendingBills();
    expect(requeryCalls).toHaveLength(0);
  });

  it("re-issues a refund whose credit went missing", async () => {
    const { walletId, txId } = await seedDebited({ amount: "19.00", balance: "500.00" });
    await client.query(
      `UPDATE transactions SET status = 'refunded', bill_provider = 'vtpass' WHERE id = $1`,
      [txId],
    );
    await vtpassBills.reconcilePendingBills();
    expect(await refundRows(txId)).toHaveLength(1);
    expect(await balanceOf(walletId)).toBe("519.00");
  });

  it("will not requery a VTpass row whose reference was lost, and says so", async () => {
    const { walletId, txId } = await seedDebited({ amount: "19.00", balance: "500.00" });
    await client.query(
      `UPDATE transactions SET status = 'processing', bill_provider = 'vtpass',
              gateway_transaction_reference = NULL, created_at = now() - interval '90 minutes'
       WHERE id = $1`,
      [txId],
    );
    await vtpassBills.reconcilePendingBills();
    expect(requeryCalls).toHaveLength(0);
    expect((await rowOf(txId)).status).toBe("processing");
    expect(await balanceOf(walletId)).toBe("500.00");
  });
});

describe("the margin arithmetic itself", () => {
  it("is what the customer paid less what the provider charged", () => {
    expect(realMargin({ customerPaid: 1000, totalCharged: 960 })).toBe(40);
  });

  it("goes negative rather than being clamped", () => {
    expect(realMargin({ customerPaid: 19, totalCharged: 19.3 })).toBeCloseTo(-0.3, 5);
  });
});

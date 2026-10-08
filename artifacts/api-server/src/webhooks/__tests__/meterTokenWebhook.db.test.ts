import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.PSB_VAS_REFERENCE_ERA = "N7Q4K2X9";

const schema = await import("@workspace/db");
const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

vi.mock("../../security.js", () => ({ verifyPsbWebhookBasicAuth: () => true }));
vi.mock("../../security", () => ({ verifyPsbWebhookBasicAuth: () => true }));
vi.mock("../../fees", () => ({ computeInboundFee: async () => 0 }));
vi.mock("../../notifications", () => ({
  createNotification: async () => undefined,
  notifyUser: async () => undefined,
}));
const notificationRequery = vi.fn(async () => ({ responseCode: "00", data: { amount: "100.00" } }));
vi.mock("../../psb-waas.js", () => ({
  notificationRequery,
  upgradeStatus: async () => ({ status: "SUCCESS", data: { status: "APPROVED" } }),
}));

const { handleInboundWebhook } = await import("../handleInboundWebhook.js");
const { PsbInboundWebhook } = await import("../PsbInboundWebhook.js");
const { METER_TOKEN_COLUMNS_SQL } = await import("../../migrate_meter_token.js");
const {
  billReference,
  legacyBillReference,
  namespacedBillReference,
  transactionIdFromBillReference,
  billKindFromReference,
} = await import(
  "../../psb-bills.js"
);

const provider = new PsbInboundWebhook();

const meterTokenPayload = (over: Record<string, unknown> = {}) => ({
  eventType: "meterToken",
  billerId: "BP-IKEJA",
  customerId: "45106712345",
  customerName: "ADA OBI",
  reference: billReference("electricity", 8001),
  tokenDetails: "0123 4567 8901 2345 6789",
  debitAccount: "1100011303",
  ...over,
});

function reqRes(body: unknown) {
  const sent: { status?: number; json?: any } = {};
  const req: any = {
    body,
    query: {},
    headers: { authorization: "Basic dXNlcjpwYXNz" },
    rawBody: JSON.stringify(body),
    ip: "127.0.0.1",
    get: () => undefined,
  };
  const res: any = {
    headersSent: false,
    status(code: number) {
      sent.status = code;
      return this;
    },
    json(payload: any) {
      sent.json = payload;
      this.headersSent = true;
      return this;
    },
  };
  return { req, res, sent };
}

const settle = () => new Promise((r) => setTimeout(r, 30));

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE wallets (
      id serial PRIMARY KEY, user_id text NOT NULL,
      balance numeric(14,2) NOT NULL DEFAULT 0, currency text NOT NULL DEFAULT 'NGN'
    );
    CREATE TABLE transactions (
      id                            serial PRIMARY KEY,
      wallet_transaction_reference  uuid NOT NULL DEFAULT gen_random_uuid(),
      gateway_transaction_reference text,
      from_wallet_id integer, to_wallet_id integer,
      amount numeric(10,2) NOT NULL,
      available_balance_before numeric(10,2), available_balance_after numeric(10,2),
      type text NOT NULL, direction text, status text NOT NULL, note text,
      created_at timestamp NOT NULL DEFAULT now(),
      assigned_admin_id text, transfer_note text, bill_provider text,
      reconciliation_status text, last_requery_at timestamp,
      requery_attempts integer NOT NULL DEFAULT 0,
      provider_status text, reconciliation_note text
    );
    CREATE TABLE webhook_logs (
      id serial PRIMARY KEY, provider text NOT NULL, event_ref text NOT NULL,
      event_type text, status text NOT NULL DEFAULT 'processed',
      processed_at timestamp NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX webhook_logs_provider_event_ref_idx ON webhook_logs (provider, event_ref);
    CREATE TABLE webhook_queue (
      id serial PRIMARY KEY, provider text NOT NULL, payload text, headers text,
      status text NOT NULL DEFAULT 'pending', attempts integer NOT NULL DEFAULT 0,
      last_error text, processed_at timestamp, created_at timestamp DEFAULT now()
    );
  `);
  for (const stmt of METER_TOKEN_COLUMNS_SQL) await client.exec(stmt);
});

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  notificationRequery.mockClear();
  await client.exec(`
    DELETE FROM webhook_queue; DELETE FROM webhook_logs;
    DELETE FROM transactions; DELETE FROM wallets;
    ALTER SEQUENCE wallets_id_seq RESTART WITH 1;
    INSERT INTO wallets (user_id, balance) VALUES ('u-ada', 5000.00);
  `);
});

async function seedElectricity(id = 8001, over: { type?: string; status?: string; token?: string } = {}) {
  await client.query(
    `INSERT INTO transactions
       (id, gateway_transaction_reference, from_wallet_id, amount, type, direction, status, note,
        bill_provider, meter_token)
     VALUES ($1, $2, 1, 5000.00, $3, 'DEBIT', $4, 'Electricity', 'psb', $5)`,
    [id, billReference("electricity", id), over.type ?? "electricity", over.status ?? "processing", over.token ?? null],
  );
}

const rowOf = async (id: number) =>
  (
    await client.query<{ status: string; meter_token: string | null; meter_token_at: string | null; amount: string }>(
      `SELECT status, meter_token, meter_token_at, amount FROM transactions WHERE id = $1`,
      [id],
    )
  ).rows[0]!;

const balance = async () =>
  (await client.query<{ balance: string }>(`SELECT balance FROM wallets WHERE id = 1`)).rows[0]!.balance;

const logs = async () =>
  (
    await client.query<{ event_ref: string; event_type: string; status: string }>(
      `SELECT event_ref, event_type, status FROM webhook_logs ORDER BY id`,
    )
  ).rows;

describe("classification", () => {
  const parse = (body: any, query: any = {}) =>
    provider.parse({ body, query, headers: {}, rawBody: JSON.stringify(body) } as any);

  it("classifies the documented payload, and does not silently ignore it", () => {
    const evt = parse(meterTokenPayload());
    expect(evt.kind).toBe("meter_token");
    expect(evt.kind).not.toBe("ignored");
    expect(evt.meterToken).toBe("0123 4567 8901 2345 6789");
    expect(evt.meterCustomerId).toBe("45106712345");
    expect(evt.meterBillerId).toBe("BP-IKEJA");
  });

  it("recognises it by shape even without the eventType field", () => {
    const { eventType, ...withoutType } = meterTokenPayload() as any;
    expect(parse(withoutType).kind).toBe("meter_token");
  });

  it("recognises it by eventType even if the shape changes", () => {
    const evt = parse({ eventType: "meterToken", reference: billReference("electricity", 8001) });
    expect(evt.kind).toBe("meter_token");
  });

  it("keys idempotency on their echo of our reference, namespaced", () => {
    const evt = parse(meterTokenPayload());
    expect(evt.providerRef).toBe(`metertoken:${billReference("electricity", 8001)}`);
    expect(evt.merchantRef).toBe(billReference("electricity", 8001));
  });

  it("carries no amount, because the payload has none", () => {
    expect(parse(meterTokenPayload()).amount).toBeUndefined();
  });

  it("is still recognised when the reference carries 9PSB's own PPY- prefix", () => {
    const evt = parse(meterTokenPayload({ reference: `PPY-${billReference("electricity", 8001)}` }));
    expect(evt.kind).toBe("meter_token");
    expect(transactionIdFromBillReference(evt.merchantRef)).toBe(8001);
  });

  it("does not swallow an inflow that happens to mention a token", () => {
    const inflow = parse({
      amount: "5000.00",
      accountnumber: "1100011303",
      nipsessionid: "999000111222333444555666777888999",
      narration: "Trf from ADA",
    });
    expect(inflow.kind).toBe("bank_credit");
  });
});

describe("the acknowledgement 9PSB requires", () => {
  it("is byte-for-byte the envelope in their spec", async () => {
    await seedElectricity();
    const { req, res, sent } = reqRes(meterTokenPayload());
    await handleInboundWebhook(provider as any, req, res);
    await settle();

    expect(sent.status).toBe(200);
    expect(sent.json).toEqual({ success: true, status: "success", code: "00", message: "Acknowledged" });
  });
});

describe("recording the token", () => {
  it("writes it to the transaction the reference names", async () => {
    await seedElectricity();
    const { req, res } = reqRes(meterTokenPayload());
    await handleInboundWebhook(provider as any, req, res);
    await settle();

    const row = await rowOf(8001);
    expect(row.meter_token).toBe("0123 4567 8901 2345 6789");
    expect(row.meter_token_at).toBeTruthy();
  });

  it("correlates a reference carrying 9PSB's PPY- prefix", async () => {
    await seedElectricity();
    const { req, res } = reqRes(
      meterTokenPayload({ reference: `PPY-${billReference("electricity", 8001)}` }),
    );
    await handleInboundWebhook(provider as any, req, res);
    await settle();

    expect((await rowOf(8001)).meter_token).toBe("0123 4567 8901 2345 6789");
  });

  it("moves no money and does not touch the ledger status", async () => {
    await seedElectricity();
    const before = await balance();

    const { req, res } = reqRes(meterTokenPayload());
    await handleInboundWebhook(provider as any, req, res);
    await settle();

    const row = await rowOf(8001);
    expect(row.status).toBe("processing");
    expect(row.amount).toBe("5000.00");
    expect(await balance()).toBe(before);
  });

  it("never calls the money requery", async () => {
    await seedElectricity();
    const { req, res } = reqRes(meterTokenPayload());
    await handleInboundWebhook(provider as any, req, res);
    await settle();
    expect(notificationRequery).not.toHaveBeenCalled();
  });

  it("creates no new ledger row", async () => {
    await seedElectricity();
    const { req, res } = reqRes(meterTokenPayload());
    await handleInboundWebhook(provider as any, req, res);
    await settle();
    const n = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM transactions`);
    expect(n.rows[0]!.n).toBe(1);
  });
});

describe("idempotency", () => {
  it("is unchanged by a redelivery of the same notification", async () => {
    await seedElectricity();
    for (let i = 0; i < 3; i++) {
      const { req, res } = reqRes(meterTokenPayload());
      await handleInboundWebhook(provider as any, req, res);
      await settle();
    }
    const row = await rowOf(8001);
    expect(row.meter_token).toBe("0123 4567 8901 2345 6789");
    expect((await logs()).filter((l) => l.status === "processed").length).toBeGreaterThan(0);
  });

  it("keeps the FIRST token and refuses to overwrite it with a different one", async () => {
    await seedElectricity(8001, { token: "1111 1111 1111 1111 1111" });
    const { req, res } = reqRes(meterTokenPayload({ tokenDetails: "2222 2222 2222 2222 2222" }));
    await handleInboundWebhook(provider as any, req, res);
    await settle();

    expect((await rowOf(8001)).meter_token).toBe("1111 1111 1111 1111 1111");
  });
});

describe("the three refusals — each releases the mutex so 9PSB retries", () => {
  const released = async () => (await logs()).some((l) => l.event_ref.startsWith("released:"));

  it("refuses a reference it cannot decode, rather than guessing a transaction", async () => {
    await seedElectricity();
    const { req, res, sent } = reqRes(meterTokenPayload({ reference: "NOT-A-REFERENCE" }));
    await handleInboundWebhook(provider as any, req, res);
    await settle();

    expect((await rowOf(8001)).meter_token).toBeNull();
    expect(await released()).toBe(true);
    expect(sent.json).toMatchObject({ code: "00" });
  });

  it("refuses a payload with no token in it", async () => {
    await seedElectricity();
    const { req, res } = reqRes(meterTokenPayload({ tokenDetails: "" }));
    await handleInboundWebhook(provider as any, req, res);
    await settle();

    expect((await rowOf(8001)).meter_token).toBeNull();
    expect(await released()).toBe(true);
  });

  it("refuses a reference whose own product letter is not electricity", async () => {
    await seedElectricity(8002);
    const { req, res } = reqRes(meterTokenPayload({ reference: billReference("airtime", 8002) }));
    await handleInboundWebhook(provider as any, req, res);
    await settle();

    expect((await rowOf(8002)).meter_token).toBeNull();
    expect(await released()).toBe(true);
  });

  it("refuses a callback from a different database era even when id and kind match", async () => {
    await seedElectricity(8001);
    const { req, res } = reqRes(
      meterTokenPayload({ reference: "9PER80000000008001" }),
    );
    await handleInboundWebhook(provider as any, req, res);
    await settle();

    expect((await rowOf(8001)).meter_token).toBeNull();
    expect(await released()).toBe(true);
  });

  it("refuses when the ROW is not electricity, even if the reference says it is", async () => {
    await seedElectricity(8001, { type: "airtime" });
    const { req, res } = reqRes(meterTokenPayload());
    await handleInboundWebhook(provider as any, req, res);
    await settle();

    expect((await rowOf(8001)).meter_token).toBeNull();
    expect(await released()).toBe(true);
  });

  it("refuses when the reference names a transaction that does not exist", async () => {
    const { req, res } = reqRes(meterTokenPayload({ reference: billReference("electricity", 999999) }));
    await handleInboundWebhook(provider as any, req, res);
    await settle();
    expect(await released()).toBe(true);
  });
});

describe("decoding a 9PSB bill reference back to a transaction", () => {
  it("round-trips legacy, historical R8, and permanent namespaced references", () => {
    for (const kind of ["airtime", "data", "electricity", "cable"] as const) {
      for (const id of [1, 42, 8001, 999999999]) {
        const shortR8 = `9P${({ airtime: "A", data: "D", electricity: "E", cable: "C" } as const)[kind]}R8${String(id).padStart(13, "0")}`;
        for (const reference of [
          billReference(kind, id),
          namespacedBillReference(kind, id, "N7Q4K2X9"),
          legacyBillReference(kind, id),
          shortR8,
        ]) {
          expect(reference.length).toBeGreaterThanOrEqual(18);
          expect(reference.length).toBeLessThanOrEqual(25);
          expect(reference).toMatch(/^[A-Z0-9]+$/);
          expect(transactionIdFromBillReference(reference)).toBe(id);
          expect(billKindFromReference(reference)).toBe(kind);
        }
      }
    }
  });

  it("activates the configured permanent namespace for new provider identities", () => {
    const previous = process.env.PSB_VAS_REFERENCE_ERA;
    process.env.PSB_VAS_REFERENCE_ERA = "N7Q4K2X9";
    try {
      expect(billReference("airtime", 2)).toBe("9PAN7Q4K2X90000000000002");
      expect(billReference("data", 4)).toBe("9PDN7Q4K2X90000000000004");
    } finally {
      if (previous === undefined) delete process.env.PSB_VAS_REFERENCE_ERA;
      else process.env.PSB_VAS_REFERENCE_ERA = previous;
    }
  });

  it("strips 9PSB's PPY- prefix, in any casing", () => {
    const ref = billReference("electricity", 8001);
    expect(transactionIdFromBillReference(`PPY-${ref}`)).toBe(8001);
    expect(transactionIdFromBillReference(`ppy-${ref}`)).toBe(8001);
    expect(billKindFromReference(`PPY-${ref}`)).toBe("electricity");
  });

  it("strips only one prefix, and only at the start", () => {
    const ref = billReference("electricity", 8001);
    expect(transactionIdFromBillReference(`PPY-PPY-${ref}`)).toBeNull();
    expect(transactionIdFromBillReference(`${ref}-PPY`)).toBeNull();
  });

  it("refuses anything that is not one of our references", () => {
    for (const bad of [
      null,
      undefined,
      "",
      "   ",
      "NOT-A-REFERENCE",
      "9PA00000000000001",
      "9PA0000000000000012",
      "9PZ000000000008001",
      "FWE000000000008001",
      "202609070749VTA0000000100",
      "9PE00000000000800x",
      "9PE 00000000008001",
    ]) {
      expect(transactionIdFromBillReference(bad as string), `${bad} should not decode`).toBeNull();
    }
  });

  it("refuses a zero or negative id rather than returning one", () => {
    expect(transactionIdFromBillReference("9PE000000000000000")).toBeNull();
  });

  it("does not accept exponent or whitespace forms that Number() would", () => {
    expect(transactionIdFromBillReference("9PE0000000000001e5")).toBeNull();
    expect(transactionIdFromBillReference("9PE0000000000 8001")).toBeNull();
  });
});


describe("9PSB reference width boundaries", () => {
  it("uses all thirteen transaction-id digits inside the permanent namespace", () => {
    const reference = namespacedBillReference("airtime", 9_999_999_999_999, "N7Q4K2X9");
    expect(reference).toBe("9PAN7Q4K2X99999999999999");
    expect(reference).toHaveLength(24);
    expect(transactionIdFromBillReference(reference)).toBe(9_999_999_999_999);
  });

  it("refuses the first fourteen-digit id rather than issuing an overlong provider reference", () => {
    expect(() => namespacedBillReference("airtime", 10_000_000_000_000, "N7Q4K2X9")).toThrow(/overflow/i);
    expect(() => legacyBillReference("airtime", 1_000_000_000_000_000)).toThrow(/overflow/i);
  });
});

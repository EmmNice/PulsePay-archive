import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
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

const {
  RECONCILIATION_COLUMNS_SQL,
  RECONCILIATION_INDEX_SQL,
  RECONCILIATION_REQUIRED,
} = await import("../migrate_reconciliation");
const { reconciliationExceptions, reconciliationExceptionCounts, classifyProviderStatus } =
  await import("../bills/reconciliationExceptions");
const { classifyVtpass } = await import("../vtpass");
const { BILL_PROVIDER_COST_TYPE } = await import("../billProviderCost");

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE transactions (
      id serial PRIMARY KEY,
      wallet_transaction_reference uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
      gateway_transaction_reference text,
      from_wallet_id integer,
      to_wallet_id integer,
      amount numeric(10,2) NOT NULL,
      type text NOT NULL,
      status text NOT NULL DEFAULT 'completed',
      note text,
      created_at timestamp DEFAULT now(),
      bill_provider text,
      meter_token                   text,
      meter_token_at                timestamp
    );
    CREATE TABLE platform_revenue (
      id serial PRIMARY KEY,
      type text NOT NULL,
      amount numeric(10,2) NOT NULL,
      wholesale_cost numeric(10,2),
      net_margin numeric(10,2),
      reference_id text,
      description text,
      created_at timestamp DEFAULT now()
    );
  `);

  for (const stmt of RECONCILIATION_COLUMNS_SQL) await client.exec(stmt);
  await client.exec(RECONCILIATION_INDEX_SQL);
});

beforeEach(async () => {
  await client.exec(`
    DELETE FROM platform_revenue; DELETE FROM transactions;
    ALTER SEQUENCE transactions_id_seq RESTART WITH 1;
  `);
});

async function seedBill(o: {
  type?: string;
  status?: string;
  providerStatus?: string | null;
  provider?: string;
  ref?: string | null;
  amount?: string;
}): Promise<number> {
  const r = await client.query<{ id: number }>(
    `INSERT INTO transactions
       (type, status, provider_status, bill_provider, gateway_transaction_reference, amount, from_wallet_id)
     VALUES ($1, $2, $3, $4, $5, $6, 1)
     RETURNING id`,
    [
      o.type ?? "airtime",
      o.status ?? "completed",
      o.providerStatus ?? null,
      o.provider ?? "vtpass",
      o.ref ?? null,
      o.amount ?? "500.00",
    ],
  );
  return r.rows[0].id;
}

async function seedProviderCost(transactionId: number, wholesaleCost: string): Promise<void> {
  await client.query(
    `INSERT INTO platform_revenue (type, amount, wholesale_cost, net_margin, reference_id, description)
     VALUES ($1, '0.00', $2, '0.00', $3, 'test')`,
    [BILL_PROVIDER_COST_TYPE, wholesaleCost, String(transactionId)],
  );
}

const kindsOf = async () => (await reconciliationExceptions()).map((e) => e.kind);

describe("the migration is valid, idempotent, and cheap", () => {
  it("adds every column the reconciler and the admin view read", async () => {
    const cols = await client.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'transactions'`,
    );
    const names = cols.rows.map((r) => r.column_name);
    for (const c of [
      "reconciliation_status",
      "last_requery_at",
      "requery_attempts",
      "provider_status",
      "reconciliation_note",
    ]) {
      expect(names).toContain(c);
    }
  });

  it("can be run twice, because it runs on every boot", async () => {
    for (const stmt of RECONCILIATION_COLUMNS_SQL) await client.exec(stmt);
    await client.exec(RECONCILIATION_INDEX_SQL);
    const cols = await client.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_name = 'transactions' AND column_name = 'reconciliation_status'`,
    );
    expect(cols.rows).toHaveLength(1);
  });

  it("defaults requery_attempts to 0 rather than NULL, so the counter can be incremented", async () => {
    const id = await seedBill({});
    const r = await client.query<{ requery_attempts: number }>(
      `SELECT requery_attempts FROM transactions WHERE id = $1`,
      [id],
    );
    expect(Number(r.rows[0].requery_attempts)).toBe(0);
  });

  it("indexes only the rows that need reconciling", async () => {
    const idx = await client.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE indexname = 'transactions_reconciliation_idx'`,
    );
    expect(idx.rows).toHaveLength(1);
    expect(idx.rows[0].indexdef).toMatch(/WHERE \(?reconciliation_status IS NOT NULL\)?/i);
  });
});

describe("class 1 — the provider delivered but our row is unresolved", () => {
  it("reports a processing row the provider says was delivered", async () => {
    await seedBill({ status: "processing", providerStatus: "delivered" });
    const found = await reconciliationExceptions();
    expect(found.map((e) => e.kind)).toEqual(["PROVIDER_SUCCESS_LEDGER_UNKNOWN"]);
    expect(found[0].detail).toMatch(/do NOT refund/i);
  });

  it("says nothing about a processing row the provider has not resolved", async () => {
    await seedBill({ status: "processing", providerStatus: 'code 000 but status "pending"' });
    expect(await kindsOf()).toEqual([]);
  });

  it("says nothing about a processing row we have not yet asked about", async () => {
    await seedBill({ status: "processing", providerStatus: null });
    expect(await kindsOf()).toEqual([]);
  });
});

describe("class 2 — the provider failed but we recorded success", () => {
  it("reports a completed row the provider says failed", async () => {
    await seedBill({ status: "completed", providerStatus: "code 016 — provider states failure" });
    const found = await reconciliationExceptions();
    expect(found.map((e) => e.kind)).toEqual(["PROVIDER_FAILED_LEDGER_SUCCESS"]);
    expect(found[0].detail).toMatch(/owed a refund/i);
  });

  it("says nothing about a completed row the provider agrees was delivered", async () => {
    await seedBill({ status: "completed", providerStatus: "delivered" });
    expect(await kindsOf()).toEqual([]);
  });
});

describe("class 3 — our float paid and we refunded the customer too", () => {
  it("reports a refunded row that also carries a provider charge", async () => {
    const id = await seedBill({ status: "refunded", amount: "1000.00" });
    await seedProviderCost(id, "985.00");
    const found = await reconciliationExceptions();
    expect(found.map((e) => e.kind)).toEqual(["FLOAT_DEBITED_CUSTOMER_REFUNDED"]);
    expect(found[0].detail).toContain("985.00");
    expect(found[0].detail).toContain("1000.00");
  });

  it("joins on the reference_id shape recordProviderCost actually writes", async () => {
    const id = await seedBill({ status: "refunded" });
    await seedProviderCost(id, "490.00");
    const found = await reconciliationExceptions();
    expect(found).toHaveLength(1);
    expect(found[0].transactionId).toBe(id);
  });

  it("says nothing about a refunded row where no provider charge was recorded", async () => {
    await seedBill({ status: "refunded", providerStatus: "code 016 — provider states failure" });
    expect(await kindsOf()).toEqual([]);
  });

  it("says nothing when the recorded charge is zero", async () => {
    const id = await seedBill({ status: "refunded" });
    await seedProviderCost(id, "0.00");
    expect(await kindsOf()).toEqual([]);
  });

  it("ignores revenue rows that are not provider costs", async () => {
    const id = await seedBill({ status: "refunded" });
    await client.query(
      `INSERT INTO platform_revenue (type, amount, wholesale_cost, reference_id)
       VALUES ('transfer_margin', '10.00', '25.00', $1)`,
      [String(id)],
    );
    expect(await kindsOf()).toEqual([]);
  });
});

describe("class 4 — we refunded but the provider delivered", () => {
  it("reports the exact outcome the thirty-minute auto-refund used to produce", async () => {
    const found = await (async () => {
      await seedBill({ status: "refunded", providerStatus: "delivered", amount: "2000.00" });
      return reconciliationExceptions();
    })();
    expect(found.map((e) => e.kind)).toEqual(["REFUNDED_BUT_PROVIDER_DELIVERED"]);
    expect(found[0].amount).toBe("2000.00");
  });

  it("does NOT report a refund the provider itself declared a failure", async () => {
    await seedBill({ status: "refunded", providerStatus: "code 016 — provider states failure" });
    expect(await kindsOf()).toEqual([]);
  });

  it("does NOT report a refund where the provider stated failure under a 000 code", async () => {
    await seedBill({ status: "refunded", providerStatus: 'code 000 with status "failed"' });
    expect(await kindsOf()).toEqual([]);
  });
});

describe("class 5 — the same service bought twice for one payment", () => {
  it("reports two ledger rows sharing one provider reference", async () => {
    await seedBill({ status: "completed", ref: "202609070749VTA0000000100" });
    await seedBill({ status: "completed", ref: "202609070749VTA0000000100" });
    const found = await reconciliationExceptions();
    expect(found.map((e) => e.kind)).toEqual([
      "DUPLICATE_PROVIDER_VEND",
      "DUPLICATE_PROVIDER_VEND",
    ]);
  });

  it("reports one row carrying two provider charges", async () => {
    const id = await seedBill({ status: "completed", ref: "202609070749VTA0000000101" });
    await seedProviderCost(id, "490.00");
    await seedProviderCost(id, "490.00");
    const found = await reconciliationExceptions();
    expect(found.map((e) => e.kind)).toEqual(["DUPLICATE_PROVIDER_VEND"]);
    expect(found[0].detail).toMatch(/2 provider cost records/);
  });

  it("says nothing about distinct references, or about rows with none", async () => {
    await seedBill({ status: "completed", ref: "202609070749VTA0000000102" });
    await seedBill({ status: "completed", ref: "202609070749VTA0000000103" });
    await seedBill({ status: "completed", ref: null });
    await seedBill({ status: "completed", ref: null });
    expect(await kindsOf()).toEqual([]);
  });
});

describe("scope and safety", () => {
  it("looks at bills only", async () => {
    await seedBill({ type: "transfer", status: "refunded", providerStatus: "delivered" });
    await seedBill({ type: "funding", status: "completed", providerStatus: "code 016 — provider states failure" });
    expect(await kindsOf()).toEqual([]);
  });

  it("changes nothing it looks at", async () => {
    const id = await seedBill({ status: "refunded", providerStatus: "delivered" });
    const before = await client.query(`SELECT * FROM transactions WHERE id = $1`, [id]);
    const revenueBefore = await client.query(`SELECT count(*)::int AS n FROM platform_revenue`);

    expect(await kindsOf()).toEqual(["REFUNDED_BUT_PROVIDER_DELIVERED"]);

    const after = await client.query(`SELECT * FROM transactions WHERE id = $1`, [id]);
    const revenueAfter = await client.query(`SELECT count(*)::int AS n FROM platform_revenue`);
    expect(after.rows[0]).toEqual(before.rows[0]);
    expect(revenueAfter.rows[0]).toEqual(revenueBefore.rows[0]);
  });

  it("reports an empty table as no exceptions rather than as an error", async () => {
    expect(await reconciliationExceptions()).toEqual([]);
    expect(await reconciliationExceptionCounts()).toEqual({ TOTAL: 0 });
  });

  it("counts per class, and totals them", async () => {
    await seedBill({ status: "refunded", providerStatus: "delivered" });
    await seedBill({ status: "processing", providerStatus: "delivered" });
    await seedBill({ status: "completed", providerStatus: "code 016 — provider states failure" });
    const counts = await reconciliationExceptionCounts();
    expect(counts.REFUNDED_BUT_PROVIDER_DELIVERED).toBe(1);
    expect(counts.PROVIDER_SUCCESS_LEDGER_UNKNOWN).toBe(1);
    expect(counts.PROVIDER_FAILED_LEDGER_SUCCESS).toBe(1);
    expect(counts.TOTAL).toBe(3);
  });

  it("names both sides of the disagreement on every entry", async () => {
    await seedBill({
      status: "refunded",
      providerStatus: "delivered",
      provider: "vtpass",
      ref: "202609070837VTA0000000106",
    });
    const [e] = await reconciliationExceptions();
    expect(e.ledgerStatus).toBe("refunded");
    expect(e.providerStatus).toBe("delivered");
    expect(e.provider).toBe("vtpass");
    expect(e.providerReference).toBe("202609070837VTA0000000106");
    expect(e.createdAt).toBeTruthy();
  });
});

describe("classifyProviderStatus agrees with the classifier that writes the column", () => {
  const reasonFor = (code: string | null, status?: string) =>
    classifyVtpass({
      httpStatus: 200,
      envelope: {
        ...(code === null ? {} : { code }),
        ...(status ? { content: { transactions: { status } } } : {}),
      },
    });

  it("reads a stated delivery as delivered", () => {
    const r = reasonFor("000", "delivered");
    expect(r.verdict).toBe("DELIVERED");
    expect(classifyProviderStatus(r.reason)).toBe("success");
  });

  it.each(["failed", "reversed"])(
    "reads a 000 code with a stated failure (%s) as failed, NOT delivered",
    (status) => {
      const r = reasonFor("000", status);
      expect(r.verdict).toBe("FAILED");
      expect(classifyProviderStatus(r.reason)).toBe("failed");
    },
  );

  it.each(["pending", "initiated"])(
    "reads a 000 code that is still %s as unknown, not as either outcome",
    (status) => {
      const r = reasonFor("000", status);
      expect(r.verdict).toBe("INDETERMINATE");
      expect(classifyProviderStatus(r.reason)).toBeNull();
    },
  );

  it("reads a 000 code with an unrecognised status as unknown", () => {
    const r = reasonFor("000", "banana");
    expect(r.verdict).toBe("INDETERMINATE");
    expect(classifyProviderStatus(r.reason)).toBeNull();
  });

  it.each(["013", "016", "017", "031", "032", "040", "091"])(
    "reads stated-failure code %s as failed",
    (code) => {
      const r = reasonFor(code);
      expect(r.verdict).toBe("FAILED");
      expect(classifyProviderStatus(r.reason)).toBe("failed");
    },
  );

  it.each(["010", "011", "012", "018", "021", "022", "023", "024", "027", "028", "034", "035", "085", "087"])(
    "reads nothing-vended code %s as failed, because a refund on it is correct",
    (code) => {
      const r = reasonFor(code);
      expect(r.verdict).toBe("NO_ATTEMPT");
      expect(classifyProviderStatus(r.reason)).toBe("failed");
    },
  );

  it.each(["001", "014", "015", "019", "030", "044", "083", "089", "099"])(
    "reads ask-again code %s as unknown, never as failure",
    (code) => {
      const r = reasonFor(code);
      expect(r.verdict).toBe("INDETERMINATE");
      expect(classifyProviderStatus(r.reason)).toBeNull();
    },
  );

  it("reads an unreadable reply as unknown", () => {
    const r = classifyVtpass({ httpStatus: 500, envelope: {} });
    expect(r.verdict).toBe("INDETERMINATE");
    expect(classifyProviderStatus(r.reason)).toBeNull();
  });

  it("reads an authorisation failure as nothing vended", () => {
    const r = classifyVtpass({ httpStatus: 401, envelope: {} });
    expect(r.verdict).toBe("NO_ATTEMPT");
    expect(classifyProviderStatus(r.reason)).toBe("failed");
  });

  it("reads 9PSB's own vocabulary, which is written to the same column", () => {
    expect(classifyProviderStatus("success")).toBe("success");
    expect(classifyProviderStatus("SUCCESS")).toBe("success");
    expect(classifyProviderStatus("failed")).toBe("failed");
    expect(classifyProviderStatus("pending")).toBeNull();
    expect(classifyProviderStatus("IN_PROGRESS")).toBeNull();
    expect(classifyProviderStatus("404")).toBeNull();
    expect(classifyProviderStatus("NOT_FOUND")).toBeNull();
    expect(classifyProviderStatus("UNKNOWN")).toBeNull();
  });

  it("treats absence as unknown rather than as an outcome", () => {
    expect(classifyProviderStatus(null)).toBeNull();
    expect(classifyProviderStatus(undefined)).toBeNull();
    expect(classifyProviderStatus("")).toBeNull();
    expect(classifyProviderStatus("   ")).toBeNull();
    expect(classifyProviderStatus("something nobody has ever sent")).toBeNull();
  });
});

describe("the reconciliation state itself", () => {
  it("is a value the exception report can carry without disturbing the money status", async () => {
    const id = await seedBill({ status: "processing", providerStatus: "delivered" });
    await client.query(
      `UPDATE transactions SET reconciliation_status = $1, reconciliation_note = 'unresolved' WHERE id = $2`,
      [RECONCILIATION_REQUIRED, id],
    );
    const r = await client.query<{ status: string; reconciliation_status: string }>(
      `SELECT status, reconciliation_status FROM transactions WHERE id = $1`,
      [id],
    );
    expect(r.rows[0].status).toBe("processing");
    expect(r.rows[0].reconciliation_status).toBe("REQUIRED");
    expect(await kindsOf()).toEqual(["PROVIDER_SUCCESS_LEDGER_UNKNOWN"]);
  });
});

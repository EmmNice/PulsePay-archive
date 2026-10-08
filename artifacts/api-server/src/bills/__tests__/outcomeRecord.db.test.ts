import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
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

const { markBillRefunded, claimBillRefund, summariseProviderVerdict, PROVIDER_VERDICT_MAX } =
  await import("../outcomeRecord.js");

const SRC = join(import.meta.dirname, "..", "..");
const read = (rel: string) => readFileSync(join(SRC, rel), "utf8");

const codeOf = (rel: string) =>
  read(rel)
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/[^\n]*/g, " ");

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE transactions (
      id                            serial PRIMARY KEY,
      gateway_transaction_reference text,
      from_wallet_id                integer,
      amount                        numeric(10,2) NOT NULL,
      type                          text NOT NULL,
      status                        text NOT NULL,
      created_at                    timestamp NOT NULL DEFAULT now(),
      bill_provider                 text,
      reconciliation_status         text,
      last_requery_at               timestamp,
      requery_attempts              integer NOT NULL DEFAULT 0,
      provider_status               text,
      reconciliation_note           text
    );
  `);
});

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  await client.exec(`
    DELETE FROM transactions;
    ALTER SEQUENCE transactions_id_seq RESTART WITH 1;
  `);
});

async function seedBill(
  over: { billProvider?: string | null; reconciliationNote?: string | null; providerStatus?: string | null } = {},
): Promise<number> {
  const r = await client.query<{ id: number }>(
    `INSERT INTO transactions (amount, type, status, bill_provider, reconciliation_note, provider_status)
     VALUES ('19000.00', 'cable', 'completed', $1, $2, $3) RETURNING id`,
    [over.billProvider ?? null, over.reconciliationNote ?? null, over.providerStatus ?? null],
  );
  return r.rows[0]!.id;
}

const rowOf = async (id: number) =>
  (
    await client.query<{
      status: string;
      bill_provider: string | null;
      provider_status: string | null;
      reconciliation_note: string | null;
      reconciliation_status: string | null;
      gateway_transaction_reference: string | null;
    }>(`SELECT status, bill_provider, provider_status, reconciliation_note, reconciliation_status,
               gateway_transaction_reference
        FROM transactions WHERE id = $1`, [id])
  ).rows[0]!;

describe("markBillRefunded", () => {
  it("records the verdict, the reason and the provider — the row that was blank on tx 129", async () => {
    const id = await seedBill();

    await markBillRefunded({
      transactionId: id,
      provider: "vtpass",
      providerReference: "20261008VTA00000001",
      evidence: "TRANSACTION FAILED (code 016)",
      note: "VTpass declined cable/DSTV:compact (code 016). Wallet refunded in full.",
    });

    const row = await rowOf(id);
    expect(row.status).toBe("refunded");
    expect(row.bill_provider).toBe("vtpass");
    expect(row.provider_status).toBe("TRANSACTION FAILED (code 016)");
    expect(row.gateway_transaction_reference).toBe("20261008VTA00000001");
    expect(row.reconciliation_note).toContain("VTpass declined cable/DSTV:compact");
  });

  it("never sets reconciliation_status — a refunded bill is resolved, not a queue item", async () => {
    const id = await seedBill();
    await markBillRefunded({ transactionId: id, provider: "psb", evidence: "PAY declined", note: "n" });
    expect((await rowOf(id)).reconciliation_status).toBeNull();
  });

  it("does NOT overwrite a bill_provider another attempt already claimed", async () => {
    const id = await seedBill({ billProvider: "vtpass" });
    await markBillRefunded({ transactionId: id, provider: "psb", evidence: "x", note: "y" });
    expect((await rowOf(id)).bill_provider).toBe("vtpass");
  });

  it("fills bill_provider when nothing claimed it — the actual tx 129 gap", async () => {
    const id = await seedBill({ billProvider: null });
    await markBillRefunded({ transactionId: id, provider: "psb", evidence: "x", note: "y" });
    expect((await rowOf(id)).bill_provider).toBe("psb");
  });

  it("keeps the FIRST reconciliation note, like settleVend does", async () => {
    const id = await seedBill({ reconciliationNote: "the first diagnosis" });
    await markBillRefunded({ transactionId: id, provider: "psb", evidence: "x", note: "a later opinion" });
    expect((await rowOf(id)).reconciliation_note).toBe("the first diagnosis");
  });

  it("DOES replace provider_status, because it is the latest evidence rather than a diagnosis", async () => {
    const id = await seedBill({ providerStatus: "PENDING" });
    await markBillRefunded({ transactionId: id, provider: "psb", evidence: "FAILED", note: "n" });
    expect((await rowOf(id)).provider_status).toBe("FAILED");
  });

  it("leaves a null provider null, so 'nobody attempted this' stays distinguishable", async () => {
    const id = await seedBill();
    await markBillRefunded({
      transactionId: id,
      provider: null,
      evidence: "no eligible provider",
      note: "No configured or healthy provider serves cable/DSTV:compact, so no vend was attempted.",
    });
    const row = await rowOf(id);
    expect(row.bill_provider).toBeNull();
    expect(row.status).toBe("refunded");
    expect(row.provider_status).toBe("no eligible provider");
  });

  it("still marks the row refunded when the provider said nothing at all", async () => {
    const id = await seedBill();
    await markBillRefunded({ transactionId: id, provider: "psb", evidence: null, note: "no verdict given" });
    const row = await rowOf(id);
    expect(row.status).toBe("refunded");
    expect(row.provider_status).toBeNull();
  });

  it("touches only the row it was given", async () => {
    const target = await seedBill();
    const bystander = await seedBill();
    await markBillRefunded({ transactionId: target, provider: "psb", evidence: "x", note: "y" });
    expect((await rowOf(bystander)).status).toBe("completed");
  });
});

describe("summariseProviderVerdict", () => {
  it("keeps a real verdict intact", () => {
    expect(summariseProviderVerdict("TRANSACTION FAILED (code 016)")).toBe("TRANSACTION FAILED (code 016)");
  });

  it("flattens whitespace, so a multi-line payload does not spend its budget on newlines", () => {
    expect(summariseProviderVerdict("FAILED\n\n   reason:   bad meter  ")).toBe("FAILED reason: bad meter");
  });

  it("returns null for nothing, so the column means 'the provider told us nothing'", () => {
    for (const empty of [null, undefined, "", "   ", "\n"]) {
      expect(summariseProviderVerdict(empty)).toBeNull();
    }
  });

  it("caps a provider that answers a failure with an HTML page", () => {
    const html = `<html><body>${"error ".repeat(500)}</body></html>`;
    const out = summariseProviderVerdict(html)!;
    expect(out.length).toBeLessThanOrEqual(PROVIDER_VERDICT_MAX);
    expect(out.endsWith("…")).toBe(true);
  });
});

describe("every refund path records a reason", () => {
  const REFUNDING_MODULES = [
    "psb-bills.ts",
    "vtpass-bills.ts",
    "flutterwave-bills.ts",
    "bills.ts",
  ] as const;

  it.each(REFUNDING_MODULES)("%s records the verdict rather than only the status", (mod) => {
    expect(read(mod)).toContain("markBillRefunded");
  });

  it.each(REFUNDING_MODULES)("%s has no bare refunded-status write left in it", (mod) => {
    const src = codeOf(mod);
    expect(src).not.toMatch(/markTx\([^)]*["']refunded["']/);
    expect(src).not.toMatch(/set\(\{\s*status:\s*["']refunded["']\s*\}\)/);
  });

  it("keeps the conditional claim on every reconciler refund", () => {
    for (const mod of ["psb-bills.ts", "vtpass-bills.ts", "flutterwave-bills.ts"]) {
      const src = codeOf(mod);
      expect(src).toContain("claimBillRefund(");
      expect(src).toMatch(/if \(!?claimed[\s&)]/);
    }
  });

  it("gives every provider's doRefund an evidence argument distinct from the customer message", () => {
    for (const mod of ["psb-bills.ts", "vtpass-bills.ts", "flutterwave-bills.ts"]) {
      expect(codeOf(mod)).toMatch(
        /const doRefund = async \(message: string, evidence: string\)/,
      );
    }
  });

  it("passes a distinct evidence string at every doRefund call site", () => {
    for (const mod of ["psb-bills.ts", "vtpass-bills.ts", "flutterwave-bills.ts"]) {
      const src = codeOf(mod);
      const calls = [...src.matchAll(/(?<!const )\bdoRefund\(/g)];
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) {
        const from = call.index! + call[0].length;
        let depth = 1;
        let sawTopLevelComma = false;
        for (let i = from; i < src.length && depth > 0; i++) {
          const ch = src[i];
          if (ch === "(") depth++;
          else if (ch === ")") depth--;
          else if (ch === "," && depth === 1) sawTopLevelComma = true;
        }
        expect(sawTopLevelComma).toBe(true);
      }
    }
  });

  it("emits the security event from the one place every refund funnels through", () => {
    const src = codeOf("bills.ts");
    expect(src).toContain("bill_auto_refunded");
    expect(src).toMatch(/function reportRefundedBill/);
    expect([...src.matchAll(/reportRefundedBill\(/g)].length).toBeGreaterThanOrEqual(3);
    for (const provider of ["psb-bills.ts", "vtpass-bills.ts", "flutterwave-bills.ts"]) {
      expect(codeOf(provider)).not.toContain("bill_auto_refunded");
    }
  });

  it("registers the event type and its severity together", () => {
    const telemetry = read("securityTelemetry.ts");
    expect(telemetry).toMatch(/\|\s*"bill_auto_refunded"/);
    expect(telemetry).toMatch(/bill_auto_refunded:\s*"low"/);
  });
});

describe("claimBillRefund", () => {
  async function seedProcessing(): Promise<number> {
    const r = await client.query<{ id: number }>(
      `INSERT INTO transactions (amount, type, status, bill_provider)
       VALUES ('19000.00', 'cable', 'processing', 'vtpass') RETURNING id`,
    );
    return r.rows[0]!.id;
  }

  it("wins on a processing row and records the reason", async () => {
    const id = await seedProcessing();
    const won = await claimBillRefund({
      transactionId: id,
      provider: "vtpass",
      evidence: "TRANSACTION FAILED",
      note: "VTpass reported FAILED on requery of cable #1.",
    });
    expect(won).toBe(true);
    const row = await rowOf(id);
    expect(row.status).toBe("refunded");
    expect(row.provider_status).toBe("TRANSACTION FAILED");
    expect(row.reconciliation_note).toContain("VTpass reported FAILED");
  });

  it("lets exactly one of two concurrent passes win", async () => {
    const id = await seedProcessing();
    const record = {
      transactionId: id,
      provider: "vtpass",
      evidence: "TRANSACTION FAILED",
      note: "first",
    };
    const results = await Promise.all([claimBillRefund(record), claimBillRefund({ ...record, note: "second" })]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("refuses a row another pass already completed, so a delivered bill is never reopened", async () => {
    const id = await seedProcessing();
    await client.query(`UPDATE transactions SET status = 'completed' WHERE id = $1`, [id]);
    const won = await claimBillRefund({ transactionId: id, provider: "vtpass", evidence: "x", note: "y" });
    expect(won).toBe(false);
    expect((await rowOf(id)).status).toBe("completed");
  });

  it("writes nothing at all when it loses", async () => {
    const id = await seedProcessing();
    await client.query(`UPDATE transactions SET status = 'completed' WHERE id = $1`, [id]);
    await claimBillRefund({ transactionId: id, provider: "vtpass", evidence: "LOSER", note: "loser note" });
    const row = await rowOf(id);
    expect(row.provider_status).toBeNull();
    expect(row.reconciliation_note).toBeNull();
  });
});

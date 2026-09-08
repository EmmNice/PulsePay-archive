/**
 * A refunded bill has to say WHY, and every refund path has to agree about it.
 * ─────────────────────────────────────────────────────────────────────────────
 * Two DStv payments were refunded on 2026-09-08 and the ledger could not explain either. The
 * provider's message existed; it went to `recordBillOutcome`, which keeps it in an in-memory
 * circuit-breaker entry and drops it on restart. `transactions` 129 was left as
 * `status=refunded` with `bill_provider`, `provider_status` and `reconciliation_note` all NULL.
 *
 * ## Why the structural tests below are the important ones
 *
 * HANDOVER.md records the failure mode that shipped three defects past green tests in one day:
 * "tests that assert one code path pass while another is broken". This defect has exactly that
 * shape — FOUR independent refund paths (three providers plus the orchestrator's `refundUnvended`)
 * each wrote `{ status: "refunded" }` and nothing else. A test that drove one provider to a refund
 * and asserted the columns would have passed while the other three stayed silent, and a fifth
 * provider added later would break it again with every test still green.
 *
 * So the behavioural assertions here run against a real Postgres, and the structural ones count
 * call sites and compare the provider modules against each other. The second kind is what fails
 * when somebody adds a provider, or "simplifies" one `doRefund` back to a bare status write.
 *
 * PGlite is Postgres compiled to WASM in-process, the same harness vtpass-bills.db.test.ts uses.
 * It matters here specifically because the write is a `COALESCE` in SQL rather than a
 * read-then-write in TypeScript, and a mock would assert the shape of a query object instead of
 * what Postgres actually does with it.
 */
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

/**
 * The same file with its comments removed.
 *
 * The structural assertions below search for CODE, and searching raw source cannot tell the
 * difference between a defect and a note about that defect. It caught itself doing exactly that:
 * the comment added to `FlwBillRecon` explaining that the path used to refund with a bare
 * `markTx(tx.id, "refunded")` made the "no bare refunded write" assertion fail, on a module that
 * no longer contains one. A rule nobody can document without breaking is a rule people delete.
 *
 * Deliberately crude — it also truncates `https://` inside string literals. That is harmless for
 * every pattern searched here, and a real parser would be a large dependency for a text check.
 */
const codeOf = (rel: string) =>
  read(rel)
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/[^\n]*/g, " ");

beforeAll(async () => {
  /*
   * Literal DDL rather than a schema push, mirroring the other .db suites: a divergence between a
   * migration and the model then fails HERE rather than in production.
   */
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

/** A bill row exactly as the routes leave it before `deliverBill`: debited, and `completed`. */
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
    }>(`SELECT status, bill_provider, provider_status, reconciliation_note, reconciliation_status
        FROM transactions WHERE id = $1`, [id])
  ).rows[0]!;

// ── The record a refund leaves behind ────────────────────────────────────────

describe("markBillRefunded", () => {
  it("records the verdict, the reason and the provider — the row that was blank on tx 129", async () => {
    const id = await seedBill();

    await markBillRefunded({
      transactionId: id,
      provider: "vtpass",
      evidence: "TRANSACTION FAILED (code 016)",
      note: "VTpass declined cable/DSTV:compact (code 016). Wallet refunded in full.",
    });

    const row = await rowOf(id);
    expect(row.status).toBe("refunded");
    expect(row.bill_provider).toBe("vtpass");
    expect(row.provider_status).toBe("TRANSACTION FAILED (code 016)");
    expect(row.reconciliation_note).toContain("VTpass declined cable/DSTV:compact");
  });

  it("never sets reconciliation_status — a refunded bill is resolved, not a queue item", async () => {
    /*
     * The distinction that keeps the reconciliation queue usable. REQUIRED means "nobody can
     * establish what happened, money is still committed, a human must act". A refund is the
     * opposite on every count. Marking ordinary declines as REQUIRED would bury the handful of
     * rows that genuinely need a person under thousands that do not.
     */
    const id = await seedBill();
    await markBillRefunded({ transactionId: id, provider: "psb", evidence: "PAY declined", note: "n" });
    expect((await rowOf(id)).reconciliation_status).toBeNull();
  });

  it("does NOT overwrite a bill_provider another attempt already claimed", async () => {
    /*
     * `bill_provider` is a CLAIM, not a label. `claimVend` sets it under `WHERE bill_provider IS
     * NULL` precisely so one attempt owns a row and a duplicate cannot mint a second request id.
     * A refund that reassigned it could hand a row VTpass had already vended to another provider's
     * reconciler.
     */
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
    // Matches settleVend, which overwrites it on every requery.
    const id = await seedBill({ providerStatus: "PENDING" });
    await markBillRefunded({ transactionId: id, provider: "psb", evidence: "FAILED", note: "n" });
    expect((await rowOf(id)).provider_status).toBe("FAILED");
  });

  it("leaves a null provider null, so 'nobody attempted this' stays distinguishable", async () => {
    /*
     * What `refundUnvended` records. A provider name here would send whoever reconciles the row to
     * a dashboard that has never heard of the reference.
     */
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

// ── What is safe to store ────────────────────────────────────────────────────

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

// ── The structural rules. These are the ones that catch the next provider. ───

describe("every refund path records a reason", () => {
  /*
   * `bills.ts` is the ORCHESTRATOR, not a fourth provider — HANDOVER.md called it one of "three
   * deliverBill implementations", which understates the surface: the providers are psb, vtpass and
   * flutterwave, and bills.ts owns `refundUnvended` on top of them. All four refund, so all four
   * are listed here.
   */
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
    /*
     * The exact shape of the original defect, in both dialects the four modules used:
     * `markTx(id, "refunded")` and `.set({ status: "refunded" })`. Either one reintroduces a row
     * that cannot say why it was refunded.
     *
     * This assertion is the reason the RECONCILER paths are covered at all. The first version of
     * this change fixed only the synchronous `doRefund` closures — the ones HANDOVER.md names — and
     * this test failed on three more: the 9PSB and VTpass reconcilers and `FlwBillRecon`, each
     * refunding with a bare status write ten minutes after the request had ended. A customer whose
     * bill was refunded by a sweep had exactly the same unexplainable row.
     */
    expect(src).not.toMatch(/markTx\([^)]*["']refunded["']/);
    expect(src).not.toMatch(/set\(\{\s*status:\s*["']refunded["']\s*\}\)/);
  });

  it("keeps the conditional claim on every reconciler refund", () => {
    /*
     * `claimBillRefund`, never `markBillRefunded`, in the reconcilers. The `WHERE status =
     * 'processing' … RETURNING id` predicate is what makes a scheduled sweep, a provider callback
     * and a customer-triggered requery resolve to exactly ONE refund. Recording a reason must not
     * cost that: an unconditional write here would remove the guarantee with every test still
     * green, because `refundOnce`'s unique index would keep the MONEY correct while the row and the
     * logs claimed a second refund had happened.
     */
    for (const mod of ["psb-bills.ts", "vtpass-bills.ts", "flutterwave-bills.ts"]) {
      const src = codeOf(mod);
      expect(src).toContain("claimBillRefund(");
      /*
       * And the claim result is BRANCHED ON rather than computed and dropped. Either polarity is
       * fine — 9PSB and VTpass guard the refund with `if (claimed …)`, Flutterwave bails out early
       * with `if (!claimed)` — but a call whose result is ignored would refund on a row it did not
       * win, which is the whole failure the predicate prevents.
       */
      expect(src).toMatch(/if \(!?claimed[\s&)]/);
    }
  });

  it("gives every provider's doRefund an evidence argument distinct from the customer message", () => {
    /*
     * Compares the three provider implementations against EACH OTHER rather than checking one.
     * Two columns exist because the provider's verdict and the customer's apology are different
     * things; a `doRefund` that took only `message` would silently put the apology in
     * `provider_status`, which is the column somebody reconciles on.
     */
    for (const mod of ["psb-bills.ts", "vtpass-bills.ts", "flutterwave-bills.ts"]) {
      expect(codeOf(mod)).toMatch(
        /const doRefund = async \(message: string, evidence: string\)/,
      );
    }
  });

  it("passes a distinct evidence string at every doRefund call site", () => {
    /*
     * Counting call sites, not spot-checking one. A refund added later that reuses the customer
     * sentence for both arguments, or forgets the second, fails here.
     */
    for (const mod of ["psb-bills.ts", "vtpass-bills.ts", "flutterwave-bills.ts"]) {
      const src = codeOf(mod);
      // Call sites, excluding the definition and the resolveExisting parameter declaration.
      const calls = [...src.matchAll(/(?<!const )\bdoRefund\(/g)];
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) {
        // Every call must have a second argument: find the matching close paren and look for a comma
        // at depth 1. Cheap and sufficient — these are all literal, hand-written call sites.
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
    /*
     * In `deliverBill`, not in each provider. Four call sites that must agree is the arrangement
     * that produced this defect in the first place.
     */
    const src = codeOf("bills.ts");
    expect(src).toContain("bill_auto_refunded");
    expect(src).toMatch(/function reportRefundedBill/);
    // Both terminal shapes: a provider's refusal, and no provider at all.
    expect([...src.matchAll(/reportRefundedBill\(/g)].length).toBeGreaterThanOrEqual(3);
    for (const provider of ["psb-bills.ts", "vtpass-bills.ts", "flutterwave-bills.ts"]) {
      expect(codeOf(provider)).not.toContain("bill_auto_refunded");
    }
  });

  it("registers the event type and its severity together", () => {
    /*
     * `SEVERITY_MAP` is `Record<SecurityEventType, Severity>`, so a missing entry is a typecheck
     * failure rather than a runtime default — but the severity CHOICE is a policy decision worth
     * pinning. `low`: a refunded bill is self-correcting and alerting on each one at bill volume
     * would train an operator to ignore the queue.
     */
    const telemetry = read("securityTelemetry.ts");
    expect(telemetry).toMatch(/\|\s*"bill_auto_refunded"/);
    expect(telemetry).toMatch(/bill_auto_refunded:\s*"low"/);
  });
});


// ── The claim, against a real Postgres ───────────────────────────────────────

describe("claimBillRefund", () => {
  /** The reconcilers only ever act on `processing` rows, so that is the state under test. */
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
    /*
     * The guarantee the predicate exists for. Both passes see a `processing` row; only one may
     * refund, because the caller credits the wallet on a `true`.
     */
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
    /*
     * A losing claim must not leave its opinion behind. If it wrote `provider_status` or a note on
     * a row it did not win, the record would describe an outcome that did not happen to it.
     */
    const id = await seedProcessing();
    await client.query(`UPDATE transactions SET status = 'completed' WHERE id = $1`, [id]);
    await claimBillRefund({ transactionId: id, provider: "vtpass", evidence: "LOSER", note: "loser note" });
    const row = await rowOf(id);
    expect(row.provider_status).toBeNull();
    expect(row.reconciliation_note).toBeNull();
  });
});

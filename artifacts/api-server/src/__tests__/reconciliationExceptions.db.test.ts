/**
 * Ledger-versus-provider disagreement detection, executed against real Postgres.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Why this had to be a database test
 *
 * The first version of `reconciliationExceptions.ts` joined a table called `provider_costs`. No such
 * table exists — the real wholesale figure is booked into `platform_revenue` by `billProviderCost.ts`.
 * Every query in that module is individually wrapped in `.catch()` so one broken class cannot hide the
 * other four, which meant the mistake produced no error anywhere: the function returned successfully,
 * two of the five classes silently never fired, and an operator reading an empty report would have
 * concluded no money was at risk.
 *
 * A source-level or mock-based test cannot catch that. Only executing the SQL can. So this file runs
 * the real queries against PGlite — real Postgres, real planner, real casts — over a schema built by
 * the real migration.
 *
 * ## What each test is actually claiming
 *
 * Two different kinds of claim, and both matter:
 *
 *   detection    — a seeded disagreement IS reported, and reported as the right class.
 *   silence      — a healthy row is NOT reported. This is the more important half. A detector that
 *                  flags correct transactions is worse than none, because the first phantom entry
 *                  teaches an operator to stop trusting the queue, and after that the real losses in
 *                  it are invisible too.
 *
 * The classifier round-trip at the bottom is the strongest test here: it feeds the actual output of
 * `classifyVtpass` — the only thing that ever writes `provider_status` on the VTpass path — through
 * `classifyProviderStatus`, for every branch the producer has. That pins the two halves together, and
 * it is the test that caught `code 000 with status "failed"` being read as a delivery.
 */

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
  /*
   * The columns the reconciliation work does NOT add, written out by hand — the same approach the
   * other .db tests take. Only the reconciliation columns come from the migration, because those are
   * the ones under test.
   */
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

  /*
   * The migration, run through its own exported SQL rather than a hand-copied version of it. If a
   * statement is not valid Postgres, this fails here — which is the check the production boot path
   * cannot give us, because there the migration is deliberately non-fatal.
   */
  for (const stmt of RECONCILIATION_COLUMNS_SQL) await client.exec(stmt);
  await client.exec(RECONCILIATION_INDEX_SQL);
});

beforeEach(async () => {
  await client.exec(`
    DELETE FROM platform_revenue; DELETE FROM transactions;
    ALTER SEQUENCE transactions_id_seq RESTART WITH 1;
  `);
});

/** One bill row. Everything optional defaults to a healthy, settled, unremarkable transaction. */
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

/** A provider-cost row exactly as `recordProviderCost` writes it: reference_id is the tx id as text. */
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
    /*
     * Not a theoretical concern: this migration is invoked unconditionally at startup, so the second
     * boot is the normal case and a missing IF NOT EXISTS would fail every deploy after the first.
     */
    for (const stmt of RECONCILIATION_COLUMNS_SQL) await client.exec(stmt);
    await client.exec(RECONCILIATION_INDEX_SQL);
    const cols = await client.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_name = 'transactions' AND column_name = 'reconciliation_status'`,
    );
    expect(cols.rows).toHaveLength(1);
  });

  it("defaults requery_attempts to 0 rather than NULL, so the counter can be incremented", async () => {
    /*
     * `attempts = attempts + 1` against NULL yields NULL, which would silently stop the counter dead
     * on its first increment and take the backoff with it.
     */
    const id = await seedBill({});
    const r = await client.query<{ requery_attempts: number }>(
      `SELECT requery_attempts FROM transactions WHERE id = $1`,
      [id],
    );
    expect(Number(r.rows[0].requery_attempts)).toBe(0);
  });

  it("indexes only the rows that need reconciling", async () => {
    /*
     * A full index on a nearly-always-NULL column would be dead weight on every write to the busiest
     * table in the schema. The partial predicate is the whole reason this is affordable.
     */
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
    // The advice matters as much as the detection: this row must be settled, never refunded.
    expect(found[0].detail).toMatch(/do NOT refund/i);
  });

  it("says nothing about a processing row the provider has not resolved", async () => {
    /*
     * The ordinary case, and by far the most common row in the table. A vend in flight is not a
     * disagreement, and reporting it as one would bury the real entries under every pending payment.
     */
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
    // Both numbers have to appear or the entry is not actionable without a second query.
    expect(found[0].detail).toContain("985.00");
    expect(found[0].detail).toContain("1000.00");
  });

  it("joins on the reference_id shape recordProviderCost actually writes", async () => {
    /*
     * This is the assertion the original `provider_costs` join failed. `reference_id` is text and
     * `transactions.id` is an integer, so the join needs an explicit cast; without it Postgres raises
     * an operator error that the per-class `.catch()` would swallow into silence.
     */
    const id = await seedBill({ status: "refunded" });
    await seedProviderCost(id, "490.00");
    const found = await reconciliationExceptions();
    expect(found).toHaveLength(1);
    expect(found[0].transactionId).toBe(id);
  });

  it("says nothing about a refunded row where no provider charge was recorded", async () => {
    /*
     * The correct refund: the provider stated a failure, nothing was charged, the customer got their
     * money back. Nobody is out of pocket and there is nothing to investigate.
     */
    await seedBill({ status: "refunded", providerStatus: "code 016 — provider states failure" });
    expect(await kindsOf()).toEqual([]);
  });

  it("says nothing when the recorded charge is zero", async () => {
    /*
     * A zero cost is not evidence our float paid. Only a positive charge means the provider took
     * money, and only then is a refund a double loss.
     */
    const id = await seedBill({ status: "refunded" });
    await seedProviderCost(id, "0.00");
    expect(await kindsOf()).toEqual([]);
  });

  it("ignores revenue rows that are not provider costs", async () => {
    /*
     * `platform_revenue` is shared by transfer margins, FX spreads and vault penalties. A transfer
     * margin that happens to carry the same numeric reference must not be read as a bill's wholesale
     * cost — that would fabricate an exception from an unrelated table row.
     */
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
    /*
     * Transaction #100 in production. VTpass returned a definitive `016`, we refunded, and that was
     * correct. Reporting it would send somebody to claw back money the customer was owed — the single
     * most damaging false positive this module could produce.
     */
    await seedBill({ status: "refunded", providerStatus: "code 016 — provider states failure" });
    expect(await kindsOf()).toEqual([]);
  });

  it("does NOT report a refund where the provider stated failure under a 000 code", async () => {
    /*
     * The specific string that broke the first classifier. `code 000 with status "failed"` is a
     * DEFINITIVE FAILURE, and a rule that matched `code 000` read it as a delivery.
     */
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
    /*
     * The other shape of the same loss, and invisible to the reference check above: one ledger row,
     * two separate charges against our float.
     */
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
    /*
     * The NULL pair is the case worth stating, because `GROUP BY` DOES collect NULLs into one group,
     * so the inner aggregate really does report them as a group of two.
     *
     * What stops that becoming a false positive is the join, not the `IS NOT NULL` filter: `d.ref =
     * t.gateway_transaction_reference` is NULL rather than true when both sides are NULL, so no row
     * matches. Verified by removing the filter — this test still passes without it. The filter is kept
     * because grouping rows that can never join is wasted work, but it is not the safety property, and
     * a comment claiming otherwise would send the next person to defend the wrong line.
     */
    expect(await kindsOf()).toEqual([]);
  });
});

describe("scope and safety", () => {
  it("looks at bills only", async () => {
    /*
     * Transfers and card transactions have their own reconcilers and their own invariants. A refunded
     * transfer is not a bill exception, and judging it by these rules would be meaningless.
     */
    await seedBill({ type: "transfer", status: "refunded", providerStatus: "delivered" });
    await seedBill({ type: "funding", status: "completed", providerStatus: "code 016 — provider states failure" });
    expect(await kindsOf()).toEqual([]);
  });

  it("changes nothing it looks at", async () => {
    /*
     * The guarantee that makes this safe to expose on an admin route and safe to run on a schedule.
     * The bug this whole area is recovering from was an automated process acting on no evidence, so
     * the detector is not permitted to act at all.
     */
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
    /*
     * An entry that does not say what each side claims forces a second query before anybody can act,
     * and an operator who has to go digging is an operator who deals with the queue tomorrow.
     */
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

/**
 * The producer and the consumer, pinned together.
 *
 * `provider_status` on a VTpass row is always `classifyVtpass().reason`. So rather than asserting
 * against strings copied out of that module — which would keep passing if it changed — every case
 * below generates the real reason from the real classifier and asserts what this module makes of it.
 */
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
      /*
       * The bug. VTpass answers `000` — "transaction processed" — and puts the real outcome in the
       * nested status. A classifier that matched the code called this a delivery, which would have
       * reported every correct refund as money to claw back.
       */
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
      /*
       * NO_ATTEMPT is definitive in the safe direction: the request was rejected before anything was
       * bought. Classifying it as failed is what stops a correct refund from being reported as an
       * exception, and lets a row wrongly marked `completed` be caught by class 2.
       */
      const r = reasonFor(code);
      expect(r.verdict).toBe("NO_ATTEMPT");
      expect(classifyProviderStatus(r.reason)).toBe("failed");
    },
  );

  it.each(["001", "014", "015", "019", "030", "044", "083", "089", "099"])(
    "reads ask-again code %s as unknown, never as failure",
    (code) => {
      /*
       * The set the whole integration exists to protect. `099` is processing and `014` is VTpass's own
       * duplicate guard confirming a previous attempt was accepted. Reading either as failure risks
       * refunding delivered airtime; reading it as success risks telling a customer they have a service
       * they do not.
       */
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
    // `reconcilePendingBills` stores 9PSB's raw status verbatim, so both dialects land here.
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
    /*
     * The design decision, asserted rather than described: a row awaiting reconciliation keeps
     * `status = 'processing'`, which is what both customer apps render and what is actually true. The
     * operator's view of the row lives in a separate column.
     */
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
    // And it is still detected, because the disagreement is with the provider, not with the flag.
    expect(await kindsOf()).toEqual(["PROVIDER_SUCCESS_LEDGER_UNKNOWN"]);
  });
});

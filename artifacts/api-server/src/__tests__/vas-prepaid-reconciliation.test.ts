/**
 * VTPASS PREPAID FLOAT RECONCILIATION.
 * ═════════════════════════════════════════════════════════════════════════════════════
 *
 * `asset:vas_prepaid` was one of three accounts trending monotonically negative, because customers
 * draw it down on every vend and nothing records the top-ups that fund it. VTpass is the one provider
 * that makes it reconcilable at all: it reports OUR prepaid balance, and every vend reply carries what
 * it charged that balance.
 *
 * Two claims are under test, and the second matters more than the first.
 *
 *  1. **The classification is right.** Every vend lands in exactly one class, and the classes
 *     distinguish events that need different human responses — a missing cost row is not the same
 *     problem as a duplicated one, and a refunded vend whose cost still stands is not the same as a
 *     failed vend we were charged for.
 *
 *  2. **Nothing is fabricated.** The float's absolute level is NOT reconciled and must not claim to
 *     be: the difference between VTpass's balance and our records contains every manual top-up ever
 *     made, and nothing records those. The status says `DRAWDOWN_RECONCILED`, never `RECONCILED`, and
 *     no top-up entry is invented to close the gap. 9PSB volume — where the "cost" is our own
 *     catalogue figure rather than a provider's — is counted separately and never folded in.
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

const { doubleEntryLedgerCommands, ledgerSeedCommands } = await import(
  "../migrate_double_entry_ledger.js"
);
const { VAS_PREPAID_DDL } = await import("../migrate_vas_prepaid.js");
const { classifyVend, reconcileVtpassPrepaid, VAS_VEND_TYPES } = await import(
  "../vas/vtpassReconciliation.js"
);
const { BILL_PROVIDER_COST_TYPE, PROVIDER_REPORTED_COST_PROVIDER, realMargin } = await import(
  "../billProviderCost.js"
);

const BASE_DDL = `
  CREATE TABLE wallets (
    id serial PRIMARY KEY, user_id text NOT NULL,
    balance numeric(10,2) NOT NULL DEFAULT 0.00, currency text NOT NULL DEFAULT 'NGN'
  );
  CREATE TABLE transactions (
    id serial PRIMARY KEY, from_wallet_id integer, to_wallet_id integer,
    amount numeric(10,2) NOT NULL, type text NOT NULL,
    status text NOT NULL DEFAULT 'completed', note text,
    created_at timestamp DEFAULT now(), gateway_transaction_reference text,
    available_balance_before numeric(12,2), available_balance_after numeric(12,2),
    direction text, bill_provider text, refund_status text
  );
  CREATE TABLE platform_revenue (
    id serial PRIMARY KEY, type text NOT NULL,
    amount numeric(10,2) NOT NULL, wholesale_cost numeric(10,2), net_margin numeric(10,2),
    reference_id text, description text, created_at timestamp DEFAULT now()
  );
`;

/** The reconciliation talks to a Queryable; PGlite is wired in directly. */
const q = {
  async query(text: string, params?: unknown[]) {
    const r = await client.query(text, (params ?? []) as any[]);
    return { rows: r.rows as any[] };
  },
};

async function applyAll() {
  for (const cmd of doubleEntryLedgerCommands()) await client.exec(cmd);
  for (const cmd of ledgerSeedCommands()) await client.exec(cmd);
  for (const cmd of VAS_PREPAID_DDL) await client.exec(cmd);
}

beforeAll(async () => {
  await client.exec(BASE_DDL);
  await applyAll();
});

beforeEach(async () => {
  await client.exec(`
    DROP TRIGGER IF EXISTS transactions_post_to_ledger ON transactions;
    DROP TRIGGER IF EXISTS transactions_post_to_ledger_after_update ON transactions;
    DROP TRIGGER IF EXISTS ledger_entries_append_only ON ledger_entries;
    DROP TRIGGER IF EXISTS ledger_transactions_append_only ON ledger_transactions;
    TRUNCATE ledger_entries, ledger_transactions, ledger_account_balances RESTART IDENTITY;
    TRUNCATE ledger_skipped_transactions;
    TRUNCATE vas_provider_balance_snapshot RESTART IDENTITY;
    DELETE FROM ledger_accounts;
    DELETE FROM platform_revenue;
    DELETE FROM transactions;
    DELETE FROM wallets;
  `);
  await applyAll();
});

async function wallet(): Promise<number> {
  const r = await client.query<{ id: number }>(
    `INSERT INTO wallets (user_id, balance) VALUES ('u', 100000.00) RETURNING id`,
  );
  return r.rows[0]!.id;
}

/** A vend the way a bill route writes it: the customer's price, with a provider reference. */
async function vend(opts: {
  w: number;
  type?: string;
  customer: number;
  provider?: string | null;
  status?: string;
  ref?: string;
  refundStatus?: string | null;
}): Promise<number> {
  const r = await client.query<{ id: number }>(
    `INSERT INTO transactions
       (from_wallet_id, amount, type, status, bill_provider, gateway_transaction_reference,
        refund_status, available_balance_before, available_balance_after, direction)
     VALUES ($1, $2::numeric, $3, $4, $5, $6, $7, 100000.00, 99000.00, 'DEBIT') RETURNING id`,
    [
      opts.w,
      opts.customer.toFixed(2),
      opts.type ?? "airtime",
      opts.status ?? "completed",
      opts.provider === undefined ? PROVIDER_REPORTED_COST_PROVIDER : opts.provider,
      opts.ref ?? `VT-${Math.random().toString(36).slice(2, 10)}`,
      opts.refundStatus ?? null,
    ],
  );
  return r.rows[0]!.id;
}

/** The provider's own cost figure, as `recordProviderCost` writes it. */
async function costRow(txId: number, wholesale: number, customerPaid: number) {
  const margin = realMargin({ customerPaid, totalCharged: wholesale });
  await client.query(
    `INSERT INTO platform_revenue (type, amount, wholesale_cost, net_margin, reference_id, description)
     VALUES ($1, $2::numeric, $3::numeric, $4::numeric, $5, 'test')`,
    [BILL_PROVIDER_COST_TYPE, margin.toFixed(2), wholesale.toFixed(2), margin.toFixed(2), String(txId)],
  );
}

async function snapshot(balanceNgn: number) {
  await client.query(
    `INSERT INTO vas_provider_balance_snapshot (provider, balance_minor, source)
     VALUES ($1, $2::bigint, 'GET /api/balance')`,
    [PROVIDER_REPORTED_COST_PROVIDER, String(Math.round(balanceNgn * 100))],
  );
}

// ═════════════════════════════════════════════════════════════════════════════════════

describe("classifying one vend", () => {
  const base = { provider: "vtpass", status: "completed", refunded: false, wholesaleMinor: 97000, costRowCount: 1 };

  it("matches a delivered vend with exactly one provider cost", () => {
    expect(classifyVend(base)).toBe("MATCHED");
  });

  it("reports a delivered vend with no cost row as MISSING_COST", () => {
    expect(classifyVend({ ...base, costRowCount: 0, wholesaleMinor: null })).toBe("MISSING_COST");
  });

  it("reports more than one cost row as DUPLICATE_COST", () => {
    expect(classifyVend({ ...base, costRowCount: 2 })).toBe("DUPLICATE_COST");
  });

  it("prioritises a refunded vend whose cost still stands", () => {
    /*
     * Severity order matters. A refunded vend with two cost rows is reported as the refund problem,
     * because that is the one where a customer's money is involved.
     */
    expect(classifyVend({ ...base, refunded: true })).toBe("REFUNDED_COST_NOT_REVERSED");
    expect(classifyVend({ ...base, refunded: true, costRowCount: 2 })).toBe("REFUNDED_COST_NOT_REVERSED");
  });

  it("reports a failed vend we were charged for", () => {
    expect(classifyVend({ ...base, status: "failed" })).toBe("FAILED_WITH_COST");
  });

  it("never claims to reconcile a provider that does not report its own cost", () => {
    /*
     * 9PSB's cost is OUR catalogue figure passed back to us. Treating it as evidence would put a
     * number in the reconciliation that reads as fact and is not.
     */
    for (const provider of ["psb", "flutterwave", null]) {
      expect(classifyVend({ ...base, provider })).toBe("UNEVIDENCED_PROVIDER");
    }
  });

  it("covers every VAS type the posting rules draw down the float for", () => {
    expect([...VAS_VEND_TYPES]).toEqual(["airtime", "data", "cable", "electricity", "subscription"]);
  });
});

describe("the reconciled case", () => {
  it("matches every vend and agrees with the journal", async () => {
    const w = await wallet();
    // Three VTpass vends: customer pays ₦1,000, VTpass charges ₦970 → ₦30 margin each.
    for (let i = 0; i < 3; i++) {
      const id = await vend({ w, customer: 1000 });
      await costRow(id, 970, 1000);
      /*
       * The poster trigger has ALREADY credited asset:vas_prepaid with the customer's ₦1,000 — that is
       * the defect the margin pair corrects. Only the correction is posted here, exactly as
       * `journalVasMargin` does it on the real path.
       */
      await client.query(
        `SELECT ledger_post_pair('vas:margin:' || $1, 'vas_margin', now(), 'platform_revenue', $1::text,
           ledger_account_id('asset:vas_prepaid','ASSET','NGN','PLATFORM',NULL,true),
           ledger_account_id('income:fees','INCOME','NGN','PLATFORM',NULL,true),
           3000::bigint, 'NGN', '{}'::jsonb)`,
        [String(id)],
      );
    }
    await snapshot(50000); // VTpass says we hold ₦50,000

    const r = await reconcileVtpassPrepaid(q);
    expect(r.counts.MATCHED).toBe(3);
    expect(r.recordedDrawdownMinor).toBe(291000); // 3 × ₦970
    // The journal holds -(drawdown): customer price credited, margin moved back out.
    expect(r.journalPrepaidMinor).toBe(-291000);
    expect(r.status).toBe("DRAWDOWN_RECONCILED");
  });

  it("says plainly that the float's absolute level is NOT reconciled", async () => {
    /*
     * The claim that must not be overstated. Every vend matches and the journal agrees — and the
     * float's level still cannot be checked, because top-ups are unrecorded.
     */
    const w = await wallet();
    const id = await vend({ w, customer: 1000 });
    await costRow(id, 970, 1000);
    // The margin correction, as the real path posts it. The poster already credited ₦1,000.
    await client.query(
      `SELECT ledger_post_pair('vas:margin:' || $1, 'vas_margin', now(), 'platform_revenue', $1::text,
         ledger_account_id('asset:vas_prepaid','ASSET','NGN','PLATFORM',NULL,true),
         ledger_account_id('income:fees','INCOME','NGN','PLATFORM',NULL,true),
         3000::bigint, 'NGN', '{}'::jsonb)`,
      [String(id)],
    );
    await snapshot(50000);

    const r = await reconcileVtpassPrepaid(q);
    expect(r.status).toBe("DRAWDOWN_RECONCILED");
    expect(r.reason).toMatch(/does NOT reconcile the float's absolute level/i);
    expect(r.reason).toMatch(/manual top-up/i);
    // The delta is reported, not closed: ₦50,000 reported less ₦970 drawn down.
    expect(r.unexplainedDeltaMinor).toBe(5000000 - 97000);
    // And no top-up entry was invented anywhere to make it balance.
    /*
     * No top-up was invented to close the delta. The only DEBIT against the float is the margin
     * correction, which is evidenced by the provider's own reported cost — not a funding entry.
     */
    const debits = await client.query(
      `SELECT lt.kind, count(*)::int AS n FROM ledger_entries e
         JOIN ledger_accounts a ON a.id = e.account_id
         JOIN ledger_transactions lt ON lt.id = e.transaction_id
        WHERE a.code = 'asset:vas_prepaid' AND e.direction = 'DEBIT' GROUP BY lt.kind`,
    );
    expect(debits.rows).toEqual([{ kind: "vas_margin", n: 1 }]);
  });
});

describe("exceptions a person has to see", () => {
  it("reports a vend with no provider cost", async () => {
    const w = await wallet();
    await vend({ w, customer: 1000 });
    await snapshot(50000);

    const r = await reconcileVtpassPrepaid(q);
    expect(r.counts.MISSING_COST).toBe(1);
    expect(r.status).toBe("EXCEPTIONS_FOUND");
    expect(r.reason).toMatch(/missing a provider cost/);
    expect(r.exceptions[0]!.classification).toBe("MISSING_COST");
    // The provider reference travels with the exception, so it can be checked against VTpass.
    expect(r.exceptions[0]!.providerReference).toMatch(/^VT-/);
  });

  it("reports a duplicated cost, which double-counts a drawdown", async () => {
    const w = await wallet();
    const id = await vend({ w, customer: 1000 });
    await costRow(id, 970, 1000);
    await costRow(id, 970, 1000);
    await snapshot(50000);

    const r = await reconcileVtpassPrepaid(q);
    expect(r.counts.DUPLICATE_COST).toBe(1);
    expect(r.exceptions[0]!.costRowCount).toBe(2);
    expect(r.status).toBe("EXCEPTIONS_FOUND");
  });

  it("reports a refunded vend whose cost was never reversed", async () => {
    const w = await wallet();
    const id = await vend({ w, customer: 1000, status: "refunded" });
    await costRow(id, 970, 1000);
    await snapshot(50000);

    const r = await reconcileVtpassPrepaid(q);
    expect(r.counts.REFUNDED_COST_NOT_REVERSED).toBe(1);
    expect(r.status).toBe("EXCEPTIONS_FOUND");
  });

  it("reports a failed vend we were charged for", async () => {
    const w = await wallet();
    const id = await vend({ w, customer: 1000, status: "failed" });
    await costRow(id, 970, 1000);
    await snapshot(50000);

    const r = await reconcileVtpassPrepaid(q);
    expect(r.counts.FAILED_WITH_COST).toBe(1);
    expect(r.status).toBe("EXCEPTIONS_FOUND");
  });

  it("reports a cost row with no vend behind it", async () => {
    /*
     * Invisible to a vend-first query, and a real drawdown attributed to nothing.
     */
    await costRow(999999, 970, 1000);
    await snapshot(50000);

    const r = await reconcileVtpassPrepaid(q);
    expect(r.unmatchedCostRows).toEqual([{ referenceId: "999999", wholesaleMinor: 97000 }]);
    expect(r.status).toBe("EXCEPTIONS_FOUND");
    expect(r.reason).toMatch(/cost row\(s\) with no vend/);
  });
});

describe("9PSB volume is counted, never reconciled", () => {
  it("keeps un-evidenced volume out of the reconciled drawdown", async () => {
    const w = await wallet();
    const vt = await vend({ w, customer: 1000 });
    await costRow(vt, 970, 1000);
    await vend({ w, customer: 500, provider: "psb" });
    await vend({ w, customer: 700, provider: "psb" });
    await snapshot(50000);

    const r = await reconcileVtpassPrepaid(q);
    expect(r.counts.MATCHED).toBe(1);
    expect(r.counts.UNEVIDENCED_PROVIDER).toBe(2);
    // Reconciled drawdown is VTpass only...
    expect(r.recordedDrawdownMinor).toBe(97000);
    // ...and the 9PSB volume is reported separately, at the customer's price, as un-evidenced.
    expect(r.unevidencedDrawdownMinor).toBe(120000);
    // Un-evidenced volume is not an exception; it is a provider limitation, so nothing is "wrong".
    expect(r.status).not.toBe("EXCEPTIONS_FOUND");
  });
});

describe("without an authoritative anchor", () => {
  it("refuses to report a reconciliation at all when no snapshot exists", async () => {
    const w = await wallet();
    const id = await vend({ w, customer: 1000 });
    await costRow(id, 970, 1000);

    const r = await reconcileVtpassPrepaid(q);
    expect(r.providerBalanceMinor).toBeNull();
    expect(r.unexplainedDeltaMinor).toBeNull();
    expect(r.status).toBe("NO_PROVIDER_ANCHOR");
    expect(r.reason).toMatch(/No VTpass balance snapshot/);
  });

  it("uses the most recent snapshot when several exist", async () => {
    await snapshot(10000);
    await snapshot(20000);
    await snapshot(30000);
    const r = await reconcileVtpassPrepaid(q);
    expect(r.providerBalanceMinor).toBe(3000000);
    expect(r.providerBalanceTakenAt).not.toBeNull();
  });
});

describe("the journal disagreement case", () => {
  it("is distinguished from a vend exception", async () => {
    /*
     * Every vend matches, so nothing needs chasing at the vend level — but the journal does not hold
     * what the cost rows imply. That is a different investigation and gets its own status.
     */
    const w = await wallet();
    const id = await vend({ w, customer: 1000 });
    await costRow(id, 970, 1000);
    /*
     * No margin correction posted. The poster's own entry stands at the CUSTOMER'S price, so the
     * journal says we drew ₦1,000 from the float while VTpass charged ₦970 — which is precisely the
     * overstatement `journalVasMargin` exists to remove, and it must be reported rather than absorbed.
     */
    await snapshot(50000);

    const r = await reconcileVtpassPrepaid(q);
    expect(r.counts.MATCHED).toBe(1);
    expect(r.journalPrepaidMinor).toBe(-100000);
    expect(r.recordedDrawdownMinor).toBe(97000);
    expect(r.status).toBe("JOURNAL_DISAGREES");
    expect(r.reason).toMatch(/disagree about the same events/);
  });
});

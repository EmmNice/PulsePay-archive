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
const { VAS_PREPAID_DDL, recordVasTopup } = await import("../migrate_vas_prepaid.js");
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
    TRUNCATE vas_provider_topup RESTART IDENTITY;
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

async function costRow(txId: number, wholesale: number, customerPaid: number) {
  const margin = realMargin({ customerPaid, totalCharged: wholesale });
  await client.query(
    `INSERT INTO platform_revenue (type, amount, wholesale_cost, net_margin, reference_id, description)
     VALUES ($1, $2::numeric, $3::numeric, $4::numeric, $5, 'test')`,
    [BILL_PROVIDER_COST_TYPE, margin.toFixed(2), wholesale.toFixed(2), margin.toFixed(2), String(txId)],
  );
}

async function balanceOf(code: string): Promise<number> {
  const r = await client.query<{ m: string }>(
    `SELECT COALESCE(b.balance_minor, 0)::bigint AS m
       FROM ledger_accounts a LEFT JOIN ledger_account_balances b ON b.account_id = a.id
      WHERE a.code = $1`,
    [code],
  );
  return Number(r.rows[0]?.m ?? 0);
}

async function trialBalance(): Promise<number> {
  const r = await client.query<{ d: string }>(`
    SELECT COALESCE(SUM(CASE WHEN direction = 'DEBIT' THEN amount_minor ELSE -amount_minor END), 0)::bigint AS d
      FROM ledger_entries`);
  return Number(r.rows[0]?.d ?? 0);
}

async function snapshot(balanceNgn: number, environment: "sandbox" | "live" | "unknown" = "sandbox") {
  await client.query(
    `INSERT INTO vas_provider_balance_snapshot (provider, balance_minor, source, environment)
     VALUES ($1, $2::bigint, 'GET /api/balance', $3)`,
    [PROVIDER_REPORTED_COST_PROVIDER, String(Math.round(balanceNgn * 100)), environment],
  );
}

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
    expect(classifyVend({ ...base, refunded: true })).toBe("REFUNDED_COST_NOT_REVERSED");
    expect(classifyVend({ ...base, refunded: true, costRowCount: 2 })).toBe("REFUNDED_COST_NOT_REVERSED");
  });

  it("reports a failed vend we were charged for", () => {
    expect(classifyVend({ ...base, status: "failed" })).toBe("FAILED_WITH_COST");
  });

  it("never claims to reconcile a provider that does not report its own cost", () => {
    for (const provider of ["psb", "flutterwave", null]) {
      expect(classifyVend({ ...base, provider })).toBe("UNEVIDENCED_PROVIDER");
    }
  });

  it("covers every VAS type the posting rules draw down the float for", () => {
    expect([...VAS_VEND_TYPES]).toEqual(["airtime", "data", "cable", "electricity", "subscription"]);
  });
});

describe("recording money INTO the float", () => {
  async function topupRows() {
    const r = await client.query(
      `SELECT provider, amount_minor, provider_reference, source, recorded_by, note, journal_ref,
              occurred_at, recorded_at
         FROM vas_provider_topup ORDER BY id`,
    );
    return r.rows as any[];
  }

  it("records the full provenance of a top-up", async () => {
    const when = new Date("2026-09-10T09:30:00.000Z");
    const r = await recordVasTopup({
      provider: "vtpass",
      amountMinor: 5000000,
      providerReference: "BANK-REF-001",
      source: "MANUAL_BANK_TRANSFER",
      occurredAt: when,
      recordedBy: "staff-42",
      note: "GTB transfer",
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.duplicate).toBe(false);
    expect(r.journalRef).toBe("vas:topup:vtpass:BANK-REF-001");

    const rows = await topupRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      provider: "vtpass",
      provider_reference: "BANK-REF-001",
      source: "MANUAL_BANK_TRANSFER",
      recorded_by: "staff-42",
      note: "GTB transfer",
      journal_ref: "vas:topup:vtpass:BANK-REF-001",
    });
    expect(Number(rows[0].amount_minor)).toBe(5000000);
    expect(new Date(rows[0].occurred_at).toISOString()).toBe(when.toISOString());
  });

  it("journals a real top-up out of PulsePay's own bank, never out of customer money", async () => {
    await recordVasTopup({
      provider: "vtpass",
      amountMinor: 5000000,
      providerReference: "BANK-REF-002",
      source: "MANUAL_BANK_TRANSFER",
      occurredAt: new Date(),
      recordedBy: "staff-42",
    });
    expect(await balanceOf("asset:vas_prepaid")).toBe(5000000);
    expect(await balanceOf("cash:operating:bank")).toBe(-5000000);
    expect(await balanceOf("cash:psb:float")).toBe(0);
    expect(await trialBalance()).toBe(0);
  });

  it("credits an attested opening position to equity, not to the operating account", async () => {
    await recordVasTopup({
      provider: "vtpass",
      amountMinor: 12000000,
      providerReference: "OPENING-2026-09",
      source: "OPENING_POSITION",
      occurredAt: new Date(),
      recordedBy: "staff-1",
      note: "float held ₦120,000 when recording began",
    });
    expect(await balanceOf("asset:vas_prepaid")).toBe(12000000);
    expect(await balanceOf("equity:opening_balance")).toBe(12000000);
    expect(await balanceOf("cash:operating:bank")).toBe(0);
    expect(await trialBalance()).toBe(0);
  });

  it("is idempotent on the provider reference, so re-entering a statement cannot double-count", async () => {
    const input = {
      provider: "vtpass",
      amountMinor: 5000000,
      providerReference: "BANK-REF-DUP",
      source: "MANUAL_BANK_TRANSFER" as const,
      occurredAt: new Date(),
      recordedBy: "staff-42",
    };
    const first = await recordVasTopup(input);
    const second = await recordVasTopup(input);
    const third = await recordVasTopup({ ...input, amountMinor: 9999999 });

    expect(first.ok && first.duplicate).toBe(false);
    expect(second.ok && second.duplicate).toBe(true);
    expect(third.ok && third.duplicate).toBe(true);
    expect(await topupRows()).toHaveLength(1);
    expect(await balanceOf("asset:vas_prepaid")).toBe(5000000);
    expect(await trialBalance()).toBe(0);
  });

  it("refuses a row that could not be defended", async () => {
    const base = {
      provider: "vtpass",
      amountMinor: 5000,
      providerReference: "R",
      source: "MANUAL_BANK_TRANSFER" as const,
      occurredAt: new Date(),
      recordedBy: "staff-1",
    };
    expect((await recordVasTopup({ ...base, recordedBy: "  " })).ok).toBe(false);
    expect((await recordVasTopup({ ...base, providerReference: " " })).ok).toBe(false);
    expect((await recordVasTopup({ ...base, amountMinor: 0 })).ok).toBe(false);
    expect((await recordVasTopup({ ...base, amountMinor: -100 })).ok).toBe(false);
    expect((await recordVasTopup({ ...base, amountMinor: 10.5 })).ok).toBe(false);
    expect((await recordVasTopup({ ...base, occurredAt: new Date("nope") })).ok).toBe(false);
    expect(await topupRows()).toHaveLength(0);
    expect(await trialBalance()).toBe(0);
  });
});

describe("the reconciled case", () => {
  it("matches every vend and agrees with the journal", async () => {
    const w = await wallet();
    for (let i = 0; i < 3; i++) {
      const id = await vend({ w, customer: 1000 });
      await costRow(id, 970, 1000);
      await client.query(
        `SELECT ledger_post_pair('vas:margin:' || $1, 'vas_margin', now(), 'platform_revenue', $1::text,
           ledger_account_id('asset:vas_prepaid','ASSET','NGN','PLATFORM',NULL,true),
           ledger_account_id('income:fees','INCOME','NGN','PLATFORM',NULL,true),
           3000::bigint, 'NGN', '{}'::jsonb)`,
        [String(id)],
      );
    }
    await snapshot(50000);

    const r = await reconcileVtpassPrepaid(q);
    expect(r.counts.MATCHED).toBe(3);
    expect(r.recordedDrawdownMinor).toBe(291000);
    expect(r.journalPrepaidMinor).toBe(-291000);
    expect(r.status).toBe("DRAWDOWN_RECONCILED");
  });

  it("says plainly that the float's absolute level is NOT reconciled", async () => {
    const w = await wallet();
    const id = await vend({ w, customer: 1000 });
    await costRow(id, 970, 1000);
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
    expect(r.topupCount).toBe(0);
    expect(r.openingPositionPinned).toBe(false);
    expect(r.reason).toMatch(/No opening position has been pinned for the "sandbox" environment/i);
    expect(r.reason).toMatch(/sandbox balance is never used as the production opening position/i);
    expect(r.unexplainedDeltaMinor).toBe(5000000 - -97000);
    const debits = await client.query(
      `SELECT lt.kind, count(*)::int AS n FROM ledger_entries e
         JOIN ledger_accounts a ON a.id = e.account_id
         JOIN ledger_transactions lt ON lt.id = e.transaction_id
        WHERE a.code = 'asset:vas_prepaid' AND e.direction = 'DEBIT' GROUP BY lt.kind`,
    );
    expect(debits.rows).toEqual([{ kind: "vas_margin", n: 1 }]);
  });
});

describe("the float fully reconciled — money in, money out, level agreed", () => {
  it("reaches RECONCILED when the whole movement is accounted for", async () => {
    const w = await wallet();
    await recordVasTopup({
      provider: "vtpass",
      amountMinor: 12000000,
      providerReference: "OPENING-1",
      source: "OPENING_POSITION",
      occurredAt: new Date("2026-09-01T00:00:00.000Z"),
      recordedBy: "staff-1",
    });
    await recordVasTopup({
      provider: "vtpass",
      amountMinor: 5000000,
      providerReference: "BANK-9001",
      source: "MANUAL_BANK_TRANSFER",
      occurredAt: new Date("2026-09-05T10:00:00.000Z"),
      recordedBy: "staff-2",
    });

    const id = await vend({ w, customer: 1000 });
    await costRow(id, 970, 1000);
    await client.query(
      `SELECT ledger_post_pair('vas:margin:' || $1, 'vas_margin', now(), 'platform_revenue', $1::text,
         ledger_account_id('asset:vas_prepaid','ASSET','NGN','PLATFORM',NULL,true),
         ledger_account_id('income:fees','INCOME','NGN','PLATFORM',NULL,true),
         3000::bigint, 'NGN', '{}'::jsonb)`,
      [String(id)],
    );

    await snapshot(169030);

    const r = await reconcileVtpassPrepaid(q);
    expect(r.openingPositionMinor).toBe(12000000);
    expect(r.recordedTopupMinor).toBe(5000000);
    expect(r.topupCount).toBe(2);
    expect(r.recordedDrawdownMinor).toBe(97000);
    expect(r.journalPrepaidMinor).toBe(16903000);
    expect(r.providerBalanceMinor).toBe(16903000);
    expect(r.unexplainedDeltaMinor).toBe(0);
    expect(r.status).toBe("RECONCILED");
    expect(r.reason).toMatch(/full movement is accounted for/i);
  });

  it("keeps the opening position separate from real top-ups for the account's whole life", async () => {
    await recordVasTopup({
      provider: "vtpass", amountMinor: 12000000, providerReference: "OPEN-X",
      source: "OPENING_POSITION", occurredAt: new Date(), recordedBy: "s1",
    });
    await recordVasTopup({
      provider: "vtpass", amountMinor: 300000, providerReference: "BANK-X",
      source: "MANUAL_BANK_TRANSFER", occurredAt: new Date(), recordedBy: "s1",
    });
    await recordVasTopup({
      provider: "vtpass", amountMinor: 200000, providerReference: "BANK-Y",
      source: "PROVIDER_CREDIT", occurredAt: new Date(), recordedBy: "s1",
    });

    const r = await reconcileVtpassPrepaid(q);
    expect(r.openingPositionMinor).toBe(12000000);
    expect(r.recordedTopupMinor).toBe(500000);
    expect(r.topupCount).toBe(3);
  });

  it("falls back to DRAWDOWN_RECONCILED when a top-up is missing, rather than closing the gap", async () => {
    await recordVasTopup({
      provider: "vtpass", amountMinor: 12000000, providerReference: "OPEN-Z",
      source: "OPENING_POSITION", occurredAt: new Date(), recordedBy: "s1",
    });
    await snapshot(170000);

    const r = await reconcileVtpassPrepaid(q);
    expect(r.status).toBe("DRAWDOWN_RECONCILED");
    expect(r.unexplainedDeltaMinor).toBe(17000000 - 12000000);
    expect(r.reason).toMatch(/unrecorded/i);
    expect(r.reason).toMatch(/never closed by inference/i);
    expect(await balanceOf("asset:vas_prepaid")).toBe(12000000);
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
    expect(r.recordedDrawdownMinor).toBe(97000);
    expect(r.unevidencedDrawdownMinor).toBe(120000);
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
    const w = await wallet();
    const id = await vend({ w, customer: 1000 });
    await costRow(id, 970, 1000);
    await snapshot(50000);

    const r = await reconcileVtpassPrepaid(q);
    expect(r.counts.MATCHED).toBe(1);
    expect(r.journalPrepaidMinor).toBe(-100000);
    expect(r.recordedDrawdownMinor).toBe(97000);
    expect(r.status).toBe("JOURNAL_DISAGREES");
    expect(r.reason).toMatch(/disagree about the same events/);
  });
});

/**
 * THE LEDGER VERIFICATION SWEEP — what a failed invariant turns into.
 * ═════════════════════════════════════════════════════════════════════════════════════
 *
 * `ledgerVerify.ts` decides whether the journal is coherent; `ledgerVerifySweep.ts` decides what
 * a person is told about it. This suite covers the second, which is where the operational value
 * is: verification that nobody reads is verification that did not happen.
 *
 * Two properties matter more than the rest, and neither is about arithmetic:
 *
 *   1. **One alert per incident, not one per pass.** The sweep runs every 30 minutes and an
 *      unresolved discrepancy is re-found every time. An alert that repeats itself is one people
 *      learn to close unread — the wallet drift sweep documents the same rule.
 *
 *   2. **One incident across replicas.** Every app instance runs every scheduled job; there is no
 *      leader election anywhere in this repository. `alertCoalescing` in securityTelemetry is a
 *      per-process map and cannot dedupe across instances, so the partial unique index on the
 *      incident table is what does it. The concurrent case below is the one that proves it.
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

/** Every security event the sweep raises, so "alarm once" is directly assertable. */
const raised: Array<{ type: string; severity?: string; details?: string }> = [];
vi.mock("../securityTelemetry", () => ({
  logSecurityEvent: async (type: string, options: any = {}) => {
    raised.push({ type, severity: options.severity, details: options.details });
  },
}));

const { doubleEntryLedgerCommands, ledgerSeedCommands } = await import(
  "../migrate_double_entry_ledger.js"
);
const { LEDGER_INCIDENT_DDL } = await import("../migrate_ledger_incidents.js");
const { sweepLedgerVerification, findingsFrom, LEDGER_INCIDENT_KINDS } = await import(
  "../ledgerVerifySweep.js"
);
const { verifyLedger } = await import("../ledgerVerify.js");

/*
 * `verifyLiveLedger` takes a client off the real pool, which does not exist here. The sweep is
 * otherwise untouched — it still runs its own findings mapping, its own inserts and its own
 * alerting against PGlite.
 */
vi.mock("../ledgerVerify", async () => {
  const actual = await vi.importActual<any>("../ledgerVerify");
  return {
    ...actual,
    verifyLiveLedger: async () => actual.verifyLedger(q),
  };
});

const BASE_DDL = `
  CREATE TABLE wallets (
    id       serial PRIMARY KEY,
    user_id  text NOT NULL,
    balance  numeric(10,2) NOT NULL DEFAULT 0.00,
    currency text NOT NULL DEFAULT 'NGN'
  );
  CREATE TABLE transactions (
    id serial PRIMARY KEY,
    from_wallet_id integer,
    to_wallet_id integer,
    amount numeric(10,2) NOT NULL,
    type text NOT NULL,
    status text NOT NULL DEFAULT 'completed',
    note text,
    created_at timestamp DEFAULT now(),
    gateway_transaction_reference text,
    available_balance_before numeric(12,2),
    available_balance_after numeric(12,2),
    direction text
  );
`;

const q = {
  async query(sql: string, params?: unknown[]) {
    const r = await client.query(sql, params as any[]);
    return { rows: r.rows as any[], rowCount: r.rows.length };
  },
};

async function applyLedger() {
  for (const cmd of doubleEntryLedgerCommands()) await client.exec(cmd);
  for (const cmd of ledgerSeedCommands()) await client.exec(cmd);
}

beforeAll(async () => {
  await client.exec(BASE_DDL);
  for (const stmt of LEDGER_INCIDENT_DDL) await client.exec(stmt);
  await applyLedger();
});

beforeEach(async () => {
  raised.length = 0;
  await client.exec(`
    DROP TRIGGER IF EXISTS transactions_post_to_ledger ON transactions;
    DROP TRIGGER IF EXISTS transactions_post_to_ledger_after_update ON transactions;
    DROP TRIGGER IF EXISTS ledger_entries_append_only ON ledger_entries;
    DROP TRIGGER IF EXISTS ledger_transactions_append_only ON ledger_transactions;
    TRUNCATE ledger_entries, ledger_transactions, ledger_account_balances RESTART IDENTITY;
    TRUNCATE ledger_skipped_transactions;
    TRUNCATE ledger_verification_incident RESTART IDENTITY;
    DELETE FROM ledger_accounts;
    DELETE FROM transactions;
    DELETE FROM wallets;
  `);
  await applyLedger();
});

async function seedWallet(balance: string): Promise<number> {
  const r = await client.query<{ id: number }>(
    `INSERT INTO wallets (user_id, balance) VALUES ('u1', $1::numeric) RETURNING id`,
    [balance],
  );
  return r.rows[0]!.id;
}

async function moneyRow(opts: {
  type: string;
  amount: string;
  from?: number | null;
  to?: number | null;
  before?: string | null;
  after?: string | null;
  status?: string;
}): Promise<number> {
  const r = await client.query<{ id: number }>(
    `INSERT INTO transactions
       (from_wallet_id, to_wallet_id, amount, type, status, available_balance_before, available_balance_after)
     VALUES ($1,$2,$3::numeric,$4,$5,$6::numeric,$7::numeric) RETURNING id`,
    [
      opts.from ?? null,
      opts.to ?? null,
      opts.amount,
      opts.type,
      opts.status ?? "completed",
      opts.before ?? null,
      opts.after ?? null,
    ],
  );
  return r.rows[0]!.id;
}

async function incidents(): Promise<any[]> {
  const r = await client.query(
    `SELECT kind, severity, status, check_count, affected_count, amount_minor, detail
       FROM ledger_verification_incident ORDER BY kind`,
  );
  return r.rows as any[];
}

/** A wallet whose stored balance the journal cannot account for — the ₦5,000 shape. */
async function seedWalletDisagreement(): Promise<number> {
  const w = await seedWallet("0.00");
  await moneyRow({ type: "funding", to: w, amount: "1000.00", before: "0.00", after: "1000.00" });
  // Balance moves with no row, exactly like the production continuity break.
  await client.query(`UPDATE wallets SET balance = 950.00 WHERE id = $1`, [w]);
  return w;
}

// ═════════════════════════════════════════════════════════════════════════════════════
// The mapping — pure, no database
// ═════════════════════════════════════════════════════════════════════════════════════

describe("findingsFrom maps each broken invariant to one finding", () => {
  const clean = {
    trialBalanceMinor: 0,
    cacheDisagreements: [],
    walletDisagreements: [],
    negativeCustomerBalances: [],
    internalClearingMinor: 0,
    openingBalanceMinor: 0,
    suspenseMinor: 0,
    entryCount: 10,
    skippedTransactions: [],
    unbackedAssetPositions: [],
    authorityViolations: [],
    balanced: true,
  } as any;

  it("reports nothing for a coherent journal", () => {
    expect(findingsFrom(clean)).toEqual([]);
  });

  it("treats a non-zero trial balance as critical", () => {
    const f = findingsFrom({ ...clean, trialBalanceMinor: -250 });
    expect(f).toHaveLength(1);
    expect(f[0]!.kind).toBe("TRIAL_BALANCE_CORRUPT");
    expect(f[0]!.severity).toBe("critical");
    expect(f[0]!.amountMinor).toBe(-250);
  });

  it("treats a one-legged internal transfer as critical", () => {
    const f = findingsFrom({ ...clean, internalClearingMinor: 500000 });
    expect(f[0]!.kind).toBe("ONE_LEGGED_TRANSFER");
    expect(f[0]!.severity).toBe("critical");
    // The wording has to say where the money went, not just that a number is wrong.
    expect(f[0]!.detail).toMatch(/reached nobody/);
  });

  it("treats a wallet the journal cannot account for as critical", () => {
    const f = findingsFrom({
      ...clean,
      walletDisagreements: [{ walletId: 1, storedMinor: 30, derivedMinor: 500030, differenceMinor: -500000 }],
    });
    expect(f[0]!.kind).toBe("WALLET_DISAGREEMENT");
    expect(f[0]!.severity).toBe("critical");
    expect(f[0]!.amountMinor).toBe(-500000);
    expect(f[0]!.relatedRefs).toBe("1");
  });

  it("treats a stale balance cache as high, not critical", () => {
    // The entries are authoritative, so this is a wrong readout rather than lost money.
    const f = findingsFrom({
      ...clean,
      cacheDisagreements: [{ code: "asset:vas_prepaid", cachedMinor: 1, rebuiltMinor: 2, differenceMinor: -1 }],
    });
    expect(f[0]!.kind).toBe("CACHE_DRIFT");
    expect(f[0]!.severity).toBe("high");
  });

  it("does not raise a finding for a row that is merely awaiting settlement", () => {
    // A pending row has correctly not moved money, so its absence is not a discrepancy.
    const f = findingsFrom({
      ...clean,
      skippedTransactions: [{ reason: "awaiting_settlement", count: 3, totalMinor: 90000 }],
    });
    expect(f).toEqual([]);
  });

  it("does raise a finding for a row that cannot be placed at all", () => {
    const f = findingsFrom({
      ...clean,
      skippedTransactions: [
        { reason: "awaiting_settlement", count: 3, totalMinor: 90000 },
        { reason: "no_wallet_attribution", count: 2, totalMinor: 5000 },
      ],
    });
    expect(f).toHaveLength(1);
    expect(f[0]!.kind).toBe("UNPOSTABLE_ROWS");
    expect(f[0]!.affectedCount).toBe(2);
    expect(f[0]!.amountMinor).toBe(5000);
  });

  it("reports every broken invariant separately rather than collapsing them", () => {
    /*
     * Separate incidents on purpose: a cache drift and a negative customer position are
     * different investigations, and resolving one must not close the other.
     */
    const f = findingsFrom({
      ...clean,
      trialBalanceMinor: 1,
      internalClearingMinor: 2,
      negativeCustomerBalances: [{ code: "liability:wallet:7", balanceMinor: -300 }],
      walletDisagreements: [{ walletId: 7, storedMinor: 0, derivedMinor: 300, differenceMinor: -300 }],
      cacheDisagreements: [{ code: "x", cachedMinor: 0, rebuiltMinor: 1, differenceMinor: -1 }],
      skippedTransactions: [{ reason: "no_wallet_attribution", count: 1, totalMinor: 10 }],
      authorityViolations: [
        { walletId: 7, storedMinor: 0, derivedMinor: 300, differenceMinor: -300, occurrences: 1 },
      ],
    });
    // Every kind, each its own finding — so the set must be exactly LEDGER_INCIDENT_KINDS.
    expect(f.map((x) => x.kind).sort()).toEqual([...LEDGER_INCIDENT_KINDS].sort());
  });
});

// ═════════════════════════════════════════════════════════════════════════════════════
// The sweep — incidents and alerting
// ═════════════════════════════════════════════════════════════════════════════════════

describe("the sweep records findings and alarms once", () => {
  it("says nothing and opens no incident for a coherent journal", async () => {
    const w = await seedWallet("0.00");
    await moneyRow({ type: "funding", to: w, amount: "1000.00", before: "0.00", after: "1000.00" });
    await client.query(`UPDATE wallets SET balance = 1000.00 WHERE id = $1`, [w]);

    const summary = await sweepLedgerVerification();
    expect(summary.balanced).toBe(true);
    expect(summary.findings).toBe(0);
    expect(summary.newIncidents).toBe(0);
    expect(raised).toEqual([]);
    expect(await incidents()).toEqual([]);
  });

  it("opens an incident and raises exactly one alert for a wallet it cannot account for", async () => {
    await seedWalletDisagreement();

    const summary = await sweepLedgerVerification();
    expect(summary.balanced).toBe(false);
    expect(summary.newIncidents).toBe(1);

    const rows = await incidents();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.kind).toBe("WALLET_DISAGREEMENT");
    expect(rows[0]!.status).toBe("OPEN");
    expect(Number(rows[0]!.check_count)).toBe(1);

    expect(raised).toHaveLength(1);
    expect(raised[0]!.type).toBe("ledger_verification_failed");
    expect(raised[0]!.severity).toBe("critical");
    // The house convention: the alert says what will and will not happen next.
    expect(raised[0]!.details).toMatch(/Nothing has been changed — this needs a person/);
  });

  it("does not alarm again on the next pass, but does count the observation", async () => {
    await seedWalletDisagreement();

    await sweepLedgerVerification();
    expect(raised).toHaveLength(1);

    // Four more passes over an unresolved discrepancy — a full two hours at the real cadence.
    for (let i = 0; i < 4; i++) await sweepLedgerVerification();

    expect(raised).toHaveLength(1); // still one
    const rows = await incidents();
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]!.check_count)).toBe(5);
  });

  it("refreshes the observed figures while an incident stays open", async () => {
    const w = await seedWalletDisagreement();
    await sweepLedgerVerification();
    const before = (await incidents())[0]!;

    // The drift widens. The incident must reflect what is true now, not what was first seen.
    await client.query(`UPDATE wallets SET balance = 100.00 WHERE id = $1`, [w]);
    await sweepLedgerVerification();
    const after = (await incidents())[0]!;

    expect(after.amount_minor).not.toBe(before.amount_minor);
    expect(Number(after.check_count)).toBe(2);
    expect(after.status).toBe("OPEN");
  });

  it("alarms again once a human has closed the incident and the fault recurs", async () => {
    await seedWalletDisagreement();
    await sweepLedgerVerification();
    expect(raised).toHaveLength(1);

    // Only a human closes one of these; the sweep never sets RESOLVED itself.
    await client.query(
      `UPDATE ledger_verification_incident SET status = 'RESOLVED', resolved_at = now(),
              resolved_by = 'admin', resolution_note = 'investigated' WHERE status = 'OPEN'`,
    );

    await sweepLedgerVerification();
    expect(raised).toHaveLength(2);
    const rows = await incidents();
    expect(rows.filter((r) => r.status === "OPEN")).toHaveLength(1);
    expect(rows.filter((r) => r.status === "RESOLVED")).toHaveLength(1);
  });

  it("opens one incident per kind so resolving one does not hide another", async () => {
    // A wallet the journal cannot explain AND a row it could not place at all.
    await seedWalletDisagreement();
    await moneyRow({ type: "airtime", amount: "50.00", from: null, to: null });

    const summary = await sweepLedgerVerification();
    expect(summary.newIncidents).toBe(2);
    const kinds = (await incidents()).map((r) => r.kind);
    expect(kinds).toEqual(["UNPOSTABLE_ROWS", "WALLET_DISAGREEMENT"]);
    expect(raised).toHaveLength(2);
  });

  it("survives concurrent passes without duplicating an incident or an alert", async () => {
    /*
     * This is the replica case. Every app instance runs every scheduled job and there is no
     * leader election in this repository, so several sweeps genuinely do find the same
     * discrepancy at once. The partial unique index is what makes exactly one of them the
     * reporter — `alertCoalescing` is per-process and could not.
     */
    await seedWalletDisagreement();

    const summaries = await Promise.all([
      sweepLedgerVerification(),
      sweepLedgerVerification(),
      sweepLedgerVerification(),
      sweepLedgerVerification(),
    ]);

    expect(await incidents()).toHaveLength(1);
    expect(raised).toHaveLength(1);
    expect(summaries.reduce((a, s) => a + s.newIncidents, 0)).toBe(1);
  });

  it("never throws when verification itself fails", async () => {
    // A detector that can take the process down is worse than no detector.
    await client.exec(`DROP TABLE ledger_entries CASCADE`);
    const summary = await sweepLedgerVerification();
    expect(summary.errors).toBeGreaterThan(0);
    expect(summary.findings).toBe(0);
    await applyLedger(); // put it back for any later case
  });
});

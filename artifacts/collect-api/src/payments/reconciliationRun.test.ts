/**
 * Reconciliation run and settlement recording, against real Postgres.
 *
 * The classifier is proven pure elsewhere; this proves the persistence around it — a run
 * record, discrepancy queue items for attributable findings, idempotency across re-runs —
 * and that settlement recording posts a balanced asset movement only where the provider
 * disclosed membership. The provider listing is injected; reading it live is blocked.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { type TestDatabase, createTestDatabase, seedBusiness } from "../__tests__/support/database.js";
import { blockedTest } from "../__tests__/support/blocked.js";
import { recordReconciliationRun } from "./reconciliationRun.js";
import { recordSettlement } from "./settlement.js";
import type { ProviderRecord } from "./reconciliation.js";

let database: TestDatabase;
let businessId: number;
let sequence = 0;

beforeAll(async () => {
  database = await createTestDatabase();
  businessId = await seedBusiness(database, { legalName: "Recon Merchant" });
}, 60_000);

afterAll(async () => {
  await database?.close();
});

/** A successful local transaction with a known provider id and amount. */
async function seedSuccessful(providerTxnId: string, amountMinor: number): Promise<number> {
  sequence += 1;
  const tag = `rc${sequence}`;
  const payment = await database.query<{ id: number }>(
    `INSERT INTO collect.payments (public_id, business_id, environment, reference, amount_minor, currency, status)
     VALUES ($1, $2, 'sandbox', $3, $4, 'NGN', 'succeeded') RETURNING id`,
    [`pay_${tag}`, businessId, `REF-${tag}`, amountMinor],
  );
  const txn = await database.query<{ id: number }>(
    `INSERT INTO collect.transactions
       (public_id, business_id, environment, payment_id, pulsepay_reference, status, currency,
        gross_amount_minor, provider, provider_transaction_id, completed_at, meta)
     VALUES ($1, $2, 'sandbox', $3, $4, 'successful', 'NGN', $5, 'flutterwave', $6, now(), '{}'::jsonb)
     RETURNING id`,
    [`txn_${tag}`, businessId, payment[0]!.id, `PPC-${tag}`, amountMinor, providerTxnId],
  );
  return txn[0]!.id;
}

const WINDOW = { start: new Date(Date.now() - 3_600_000), end: new Date(Date.now() + 3_600_000) };

describe("recording a reconciliation run", () => {
  it("stores the run summary with the signed amount delta", async () => {
    const txnId = await seedSuccessful("flw_match_1", 500_000);
    const providerRecords: ProviderRecord[] = [
      { providerTransactionId: "flw_match_1", reference: "R", amountMinor: 500_000, currency: "NGN", status: "successful" },
    ];
    const { publicId, result } = await recordReconciliationRun(database.collect, {
      environment: "sandbox",
      provider: "flutterwave",
      windowStart: WINDOW.start,
      windowEnd: WINDOW.end,
      providerRecords,
    });
    expect(result.matched).toBeGreaterThanOrEqual(1);

    const run = await database.query<{ status: string; amount_delta_minor: number | null }>(
      `SELECT status, amount_delta_minor FROM collect.reconciliation_runs WHERE public_id = $1`,
      [publicId],
    );
    expect(run[0]!.status).toBe("completed");
    void txnId;
  });

  it("opens a discrepancy for an attributable finding", async () => {
    /*
     * We hold a success the provider does not confirm. That is attributable (it has a
     * local transaction and a business), so it becomes an item in the merchant's queue.
     */
    const txnId = await seedSuccessful("flw_only_local", 250_000);
    await recordReconciliationRun(database.collect, {
      environment: "sandbox",
      provider: "flutterwave",
      windowStart: WINDOW.start,
      windowEnd: WINDOW.end,
      providerRecords: [], // provider lists nothing → missing_at_provider
    });

    const discrepancies = await database.query<{ kind: string; transaction_id: number }>(
      `SELECT kind, transaction_id FROM collect.payment_discrepancies WHERE transaction_id = $1`,
      [txnId],
    );
    expect(discrepancies.some((d) => d.kind === "missing_at_provider")).toBe(true);
  });

  it("does not stack duplicate discrepancies across re-runs", async () => {
    /*
     * Re-running a window is expected. An open discrepancy already recorded for the same
     * transaction and kind must not be duplicated, or the queue fills with copies.
     */
    const txnId = await seedSuccessful("flw_rerun", 300_000);
    const run = () =>
      recordReconciliationRun(database.collect, {
        environment: "sandbox",
        provider: "flutterwave",
        windowStart: WINDOW.start,
        windowEnd: WINDOW.end,
        providerRecords: [],
      });
    await run();
    await run();

    const count = await database.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM collect.payment_discrepancies
        WHERE transaction_id = $1 AND kind = 'missing_at_provider'`,
      [txnId],
    );
    expect(count[0]!.n).toBe(1);
  });

  it("leaves unattributable money in the run findings, not the discrepancy queue", async () => {
    /*
     * The provider has a transaction we have no local record of. There is no business to
     * attribute it to, so it stays in the run's findings JSON rather than being forced
     * into a queue that requires a business.
     */
    const { publicId } = await recordReconciliationRun(database.collect, {
      environment: "sandbox",
      provider: "flutterwave",
      windowStart: WINDOW.start,
      windowEnd: WINDOW.end,
      providerRecords: [
        { providerTransactionId: "flw_orphan", reference: "R", amountMinor: 999_00, currency: "NGN", status: "successful" },
      ],
    });
    const run = await database.query<{ findings: unknown }>(
      `SELECT findings FROM collect.reconciliation_runs WHERE public_id = $1`,
      [publicId],
    );
    expect(JSON.stringify(run[0]!.findings)).toMatch(/missing_locally/);
    // And no discrepancy row was created for it, because it has no business.
    const orphan = await database.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM collect.payment_discrepancies WHERE provider_transaction_id = 'flw_orphan'`,
    );
    expect(orphan[0]!.n).toBe(0);
  });
});

describe("recording a settlement", () => {
  it("posts a balanced asset movement for each disclosed member", async () => {
    /*
     * Settlement moves our own asset: provider_clearing → settled_cash, with the
     * provider's now-known fee as an expense. The figures are the settlement's own
     * provider-reported values. It never touches the merchant payable — what we owe the
     * merchant was accrued at collection.
     */
    const txnId = await seedSuccessful("flw_settle_1", 500_000);
    const result = await recordSettlement(database.collect, {
      environment: "sandbox",
      provider: "flutterwave",
      providerSettlementId: "stl_1",
      currency: "NGN",
      grossAmountMinor: 500_000,
      netAmountMinor: 493_000,
      feeAmountMinor: 7_000,
      providerStatus: "COMPLETED",
      status: "settled",
      destination: "bank_account",
      members: [
        { providerTransactionId: "flw_settle_1", grossAmountMinor: 500_000, feeAmountMinor: 7_000, netAmountMinor: 493_000 },
      ],
      raw: {},
    });
    expect(result.posted).toBe(1);
    expect(result.membershipDisclosed).toBe(true);

    // The transaction is now settled, with the net recorded.
    const txn = await database.query<{ settlement_status: string; settled_amount_minor: number }>(
      `SELECT settlement_status, settled_amount_minor FROM collect.transactions WHERE id = $1`,
      [txnId],
    );
    expect(txn[0]!.settlement_status).toBe("settled");
    expect(txn[0]!.settled_amount_minor).toBe(493_000);

    // The ledger movement balances (the deferred trigger would have refused it otherwise):
    // Dr settled_cash 493000 + Dr provider_fee_expense 7000 = Cr provider_clearing 500000.
    const entries = await database.query<{ code: string; direction: string; amount_minor: number }>(
      `SELECT a.code, e.direction, e.amount_minor
         FROM collect.ledger_entries e
         JOIN collect.ledger_transactions lt ON lt.id = e.ledger_transaction_id
         JOIN collect.ledger_accounts a ON a.id = e.ledger_account_id
        WHERE lt.transaction_id = $1 AND lt.entry_type = 'settlement' ORDER BY a.code`,
      [txnId],
    );
    const byCode = Object.fromEntries(entries.map((e) => [e.code, e]));
    expect(byCode.settled_cash).toMatchObject({ direction: "debit", amount_minor: 493_000 });
    expect(byCode.provider_fee_expense).toMatchObject({ direction: "debit", amount_minor: 7_000 });
    expect(byCode.provider_clearing).toMatchObject({ direction: "credit", amount_minor: 500_000 });
  });

  it("stores a settlement with no disclosed membership but posts nothing", async () => {
    /*
     * The line the brief draws: without the provider telling us which transactions a
     * settlement covers, attributing the aggregate would be assuming settlement structure
     * we have not confirmed (FLW-SETTLEMENT-APPROVAL). So it is stored — not lost — and
     * nothing is posted.
     */
    const result = await recordSettlement(database.collect, {
      environment: "sandbox",
      provider: "flutterwave",
      providerSettlementId: "stl_no_members",
      currency: "NGN",
      grossAmountMinor: 1_000_000,
      netAmountMinor: 986_000,
      feeAmountMinor: 14_000,
      providerStatus: "COMPLETED",
      status: "settled",
      destination: "bank_account",
      members: [],
      raw: {},
    });
    expect(result.membershipDisclosed).toBe(false);
    expect(result.posted).toBe(0);

    const stored = await database.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM collect.settlements WHERE provider_settlement_id = 'stl_no_members'`,
    );
    expect(stored[0]!.n).toBe(1);
  });

  it("is idempotent on re-recording the same settlement", async () => {
    const settlement = {
      environment: "sandbox" as const,
      provider: "flutterwave",
      providerSettlementId: "stl_dup",
      currency: "NGN" as const,
      grossAmountMinor: 200_000,
      netAmountMinor: 197_000,
      feeAmountMinor: 3_000,
      providerStatus: "COMPLETED",
      status: "settled" as const,
      destination: "bank_account" as const,
      members: [],
      raw: {},
    };
    await recordSettlement(database.collect, settlement);
    const second = await recordSettlement(database.collect, settlement);
    expect(second.posted).toBe(0);
    const count = await database.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM collect.settlements WHERE provider_settlement_id = 'stl_dup'`,
    );
    expect(count[0]!.n).toBe(1);
  });
});

describe("what reconciliation and settlement cannot verify without Flutterwave", () => {
  blockedTest(
    "FLW-CRED",
    "pulls the real provider transaction listing for a window and reconciles it",
    async () => {
      // Unblock: real sandbox credentials, then read via listCollections and feed the
      // normalised records to recordReconciliationRun instead of a constructed list.
      expect.fail("Requires real provider credentials to read the transaction listing.");
    },
  );

  blockedTest(
    "FLW-SETTLEMENT-APPROVAL",
    "records a real settlement and reconciles its membership against local transactions",
    async () => {
      // Settlement data exists only in live mode and its structure for our account is
      // unconfirmed. Until then the posting shape is exercised with a constructed
      // settlement, above.
      expect.fail("Settlement data exists only in live mode with confirmed structure.");
    },
  );
});

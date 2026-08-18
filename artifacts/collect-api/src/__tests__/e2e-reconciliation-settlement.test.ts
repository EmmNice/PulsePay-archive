/**
 * PHASE 15 — RECONCILIATION AND SETTLEMENT, ON TOP OF A REAL CREDITED COLLECTION.
 *
 * The other reconciliation suite proves the classifier and its persistence in isolation.
 * This one runs it against a transaction that got there the whole way — created over HTTP,
 * credited by a verified inbound webhook, posted to the ledger — because the interesting
 * failures live in the seam between "what we recorded" and "what the provider says".
 *
 * TWO RULES THIS SUITE EXISTS TO DEFEND
 *
 *   1. RECONCILIATION DETECTS; IT NEVER MOVES MONEY. A discrepancy is a queue item for a
 *      human. Every test that provokes one also asserts the merchant's balance did not
 *      change by a single kobo.
 *
 *   2. SETTLEMENT NEVER TOUCHES THE MERCHANT PAYABLE, and never attributes a lump the
 *      provider did not break down. What we owe a merchant was accrued at collection;
 *      settlement is our own asset moving and our own fee expense being revealed.
 *
 * The live provider reads — listing collections, reading a real settlement — need
 * credentials and provider confirmation we do not have. They stay BLOCKED and are declared
 * as such at the bottom, with their bodies written out, rather than being faked here.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestDatabase, createTestDatabase, seedBusiness } from "./support/database.js";
import { blockedRegistry, blockedSummary, blockedTest, BLOCKER_IDS } from "./support/blocked.js";
import {
  TEST_PEPPER,
  type TestApp,
  createTestApp,
  drainBackground,
  providerDouble,
} from "./support/http.js";
import { issueApiKey } from "../auth/apiKeys.js";
import { fromDecimalString } from "../money/index.js";
import { recordReconciliationRun } from "../payments/reconciliationRun.js";
import { recordSettlement } from "../payments/settlement.js";
import type { ProviderRecord } from "../payments/reconciliation.js";

let database: TestDatabase;
let app: TestApp;
let businessId: number;
let apiKey: string;
let sequence = 0;

const ngn = (value: string) => fromDecimalString(value, "NGN");
const FACE_AMOUNT_MINOR = 500_000;
const QUOTED_TRANSFER_MINOR = 510_200;
const PROVIDER_FEE_MINOR = 7_000;
const PAYABLE_MINOR = QUOTED_TRANSFER_MINOR - PROVIDER_FEE_MINOR; // 503_200

/**
 * The reconciliation window.
 *
 * Fixed dates rather than "now ± an hour", because the credited transaction's `completed_at`
 * is the provider's reported `paidAt`, which is a fixed instant in the double. A window
 * derived from wall-clock time would make this suite quietly time-dependent.
 */
const WINDOW = { start: new Date("2026-08-01T00:00:00Z"), end: new Date("2026-09-01T00:00:00Z") };
const PAID_AT = new Date("2026-08-18T12:00:00Z");

const idem = () => `idem-${(sequence += 1)}-${Math.random().toString(36).slice(2, 10)}`;

beforeAll(async () => {
  database = await createTestDatabase();
  businessId = await seedBusiness(database, { legalName: "Recon E2E Merchant" });
  apiKey = (
    await issueApiKey(database.collect, {
      businessId,
      environment: "sandbox",
      keyType: "secret",
      label: "recon",
      scopes: ["payments:read", "payments:write", "settlements:read"],
      pepper: TEST_PEPPER,
    })
  ).secret;
  app = createTestApp(database);
}, 60_000);

afterAll(async () => {
  await drainBackground();
  await database?.close();
});

interface Credited {
  readonly reference: string;
  readonly transactionId: number;
  readonly providerTransactionId: string;
}

/** Create and fully credit one payment through the real HTTP path. */
async function creditOne(): Promise<Credited> {
  sequence += 1;
  const reference = `RC-${sequence}-${Math.random().toString(36).slice(2, 8)}`;
  const providerEventId = `evt_rc_${sequence}`;
  const providerTransactionId = `flw_rc_${sequence}`;

  const created = await app.send("POST", "/v1/payments", {
    apiKey,
    idempotencyKey: idem(),
    body: {
      reference,
      amount: FACE_AMOUNT_MINOR,
      currency: "NGN",
      customer: { email: "payer@example.test" },
    },
  });
  expect(created.status).toBe(201);

  const webhookApp = createTestApp(database, {
    provider: providerDouble({
      event: { providerEventId, reference },
      verify: {
        outcome: "success",
        value: {
          providerTransactionId,
          reference,
          providerSessionRef: `SESSION-${sequence}`,
          status: "successful",
          amount: ngn("5102.00"),
          amountCharged: ngn("5102.00"),
          providerFee: ngn("70.00"),
          method: "bank_transfer",
          paidAt: PAID_AT,
          customerEmail: "payer@example.test",
          destinationAccountNumber: "7825036221",
          providerStatusRaw: "successful",
          declineReason: null,
        },
      },
    }),
  });
  const delivered = await webhookApp.send("POST", "/v1/webhooks/provider", {
    body: { event: "charge.completed" },
  });
  expect(delivered.headers["x-collect-outcome"]).toBe("credited");

  const rows = await database.query<{ id: number }>(
    `SELECT t.id FROM collect.transactions t
       JOIN collect.payments p ON p.id = t.payment_id
      WHERE p.reference = $1 AND p.business_id = $2`,
    [reference, businessId],
  );
  return { reference, transactionId: rows[0]!.id, providerTransactionId };
}

async function balanceMinor(): Promise<number> {
  const response = await app.send("GET", "/v1/balance", { apiKey });
  const balances = app.json(response).balances as { currency: string; available: number }[];
  return balances.find((b) => b.currency === "NGN")?.available ?? 0;
}

async function discrepanciesFor(transactionId: number) {
  return database.query<{ kind: string; state: string; detail: string }>(
    `SELECT kind::text AS kind, state::text AS state, detail
       FROM collect.payment_discrepancies WHERE transaction_id = $1 ORDER BY id`,
    [transactionId],
  );
}

/** The provider record that AGREES with what we hold. */
function agreeingRecord(credited: Credited): ProviderRecord {
  return {
    providerTransactionId: credited.providerTransactionId,
    reference: credited.reference,
    amountMinor: QUOTED_TRANSFER_MINOR,
    currency: "NGN",
    status: "successful",
  };
}

async function runReconciliation(providerRecords: readonly ProviderRecord[]) {
  return recordReconciliationRun(database.collect, {
    environment: "sandbox",
    provider: "flutterwave",
    windowStart: WINDOW.start,
    windowEnd: WINDOW.end,
    providerRecords,
  });
}

describe("reconciling a genuinely credited collection", () => {
  it("matches cleanly and opens no discrepancy when the provider agrees", async () => {
    const credited = await creditOne();
    const before = await balanceMinor();

    const { result } = await runReconciliation([agreeingRecord(credited)]);

    expect(result.matched).toBeGreaterThanOrEqual(1);
    expect(result.amountMismatchCount).toBe(0);
    expect(await discrepanciesFor(credited.transactionId)).toEqual([]);
    // A clean reconciliation is a no-op on the money.
    expect(await balanceMinor()).toBe(before);
  });

  it("detects an amount mismatch and queues it WITHOUT moving money", async () => {
    const credited = await creditOne();
    const before = await balanceMinor();

    // The provider now reports a different figure than the one we verified and credited.
    await runReconciliation([{ ...agreeingRecord(credited), amountMinor: 400_000 }]);

    const found = await discrepanciesFor(credited.transactionId);
    expect(found.length).toBe(1);
    // An amount mismatch and a reversal are both "the provider contradicts our record",
    // which is one discrepancy kind in the queue vocabulary.
    expect(found[0]!.kind).toBe("provider_contradiction");
    expect(found[0]!.state).toBe("open");
    /*
     * THE POINT. A detected mismatch does not "correct" the merchant's balance. Moving
     * money to make a discrepancy disappear is how a reconciliation bug becomes a financial
     * loss; the queue item is the output, and a human decides.
     */
    expect(await balanceMinor()).toBe(before);
    const entries = await database.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM collect.ledger_entries e
         JOIN collect.ledger_transactions lt ON lt.id = e.ledger_transaction_id
        WHERE lt.transaction_id = $1`,
      [credited.transactionId],
    );
    // Still exactly the two collection lines. Nothing was added to "fix" anything.
    expect(Number(entries[0]!.count)).toBe(2);
  });

  it("detects a success the provider does not confirm, and still moves nothing", async () => {
    const credited = await creditOne();
    const before = await balanceMinor();

    // The provider lists nothing at all for the window.
    await runReconciliation([]);

    const found = await discrepanciesFor(credited.transactionId);
    expect(found.length).toBeGreaterThanOrEqual(1);
    expect(found.some((f) => f.kind === "missing_at_provider")).toBe(true);
    expect(await balanceMinor()).toBe(before);
  });

  it("detects a reversal the provider reports, and still moves nothing", async () => {
    const credited = await creditOne();
    const before = await balanceMinor();

    await runReconciliation([{ ...agreeingRecord(credited), status: "reversed" }]);

    const found = await discrepanciesFor(credited.transactionId);
    expect(found.some((f) => f.kind === "provider_contradiction")).toBe(true);
    expect(found.some((f) => /revers/i.test(f.detail))).toBe(true);
    // Even a reversal is not auto-applied: reversing a credit is a money movement, and it
    // needs the same evidence any other one does.
    expect(await balanceMinor()).toBe(before);
  });

  it("does not stack duplicate queue items when the same window is re-run", async () => {
    const credited = await creditOne();
    await runReconciliation([{ ...agreeingRecord(credited), amountMinor: 123_456 }]);
    const first = await discrepanciesFor(credited.transactionId);
    expect(first.length).toBe(1);

    // Re-running a window is normal — a scheduler retries, an operator re-checks.
    await runReconciliation([{ ...agreeingRecord(credited), amountMinor: 123_456 }]);
    const second = await discrepanciesFor(credited.transactionId);
    expect(second.length).toBe(1);
  });

  it("records a run summary for every pass, so the history is auditable", async () => {
    const before = await database.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM collect.reconciliation_runs`,
    );
    await runReconciliation([]);
    const after = await database.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM collect.reconciliation_runs`,
    );
    expect(Number(after[0]!.count)).toBe(Number(before[0]!.count) + 1);
  });
});

describe("settlement recording", () => {
  it("posts the asset movement for a DISCLOSED member and leaves the payable alone", async () => {
    const credited = await creditOne();
    const balanceBefore = await balanceMinor();

    const settlement = await recordSettlement(database.collect, {
      environment: "sandbox",
      provider: "flutterwave",
      providerSettlementId: `stl_${(sequence += 1)}`,
      currency: "NGN",
      grossAmountMinor: QUOTED_TRANSFER_MINOR,
      netAmountMinor: PAYABLE_MINOR,
      feeAmountMinor: PROVIDER_FEE_MINOR,
      providerStatus: "settled",
      status: "settled",
      destination: "bank_account",
      members: [
        {
          providerTransactionId: credited.providerTransactionId,
          grossAmountMinor: QUOTED_TRANSFER_MINOR,
          feeAmountMinor: PROVIDER_FEE_MINOR,
          netAmountMinor: PAYABLE_MINOR,
        },
      ],
      raw: { source: "test-constructed settlement" },
    });

    expect(settlement.membershipDisclosed).toBe(true);
    expect(settlement.posted).toBe(1);

    // The transaction is now settled.
    const txn = await database.query<{ settlement_status: string; settled_at: string | null }>(
      `SELECT settlement_status::text AS settlement_status, settled_at
         FROM collect.transactions WHERE id = $1`,
      [credited.transactionId],
    );
    expect(txn[0]!.settlement_status).toBe("settled");
    expect(txn[0]!.settled_at).not.toBeNull();

    // The settlement posting is its own balanced group, and the provider's fee is finally
    // an expense — the figure we refused to assume at collection time.
    const entries = await database.query<{ code: string; direction: string; amount_minor: string }>(
      `SELECT a.code, e.direction, e.amount_minor::text
         FROM collect.ledger_entries e
         JOIN collect.ledger_transactions lt ON lt.id = e.ledger_transaction_id
         JOIN collect.ledger_accounts a ON a.id = e.ledger_account_id
        WHERE lt.transaction_id = $1 AND lt.entry_type = 'settlement'
        ORDER BY a.code`,
      [credited.transactionId],
    );
    expect(entries.map((e) => `${e.direction} ${e.code} ${Number(e.amount_minor)}`)).toEqual([
      `credit provider_clearing ${QUOTED_TRANSFER_MINOR}`,
      `debit provider_fee_expense ${PROVIDER_FEE_MINOR}`,
      `debit settled_cash ${PAYABLE_MINOR}`,
    ]);

    /*
     * AND THE MERCHANT'S BALANCE IS UNCHANGED.
     *
     * What we owe them was accrued when the collection was verified. Settlement is our
     * money arriving at our bank — so a settlement recorded wrongly cannot misstate what a
     * merchant is owed.
     */
    expect(await balanceMinor()).toBe(balanceBefore);
  });

  it("stores a settlement with NO disclosed membership without posting or attributing it", async () => {
    const balanceBefore = await balanceMinor();
    const providerSettlementId = `stl_lump_${(sequence += 1)}`;

    const settlement = await recordSettlement(database.collect, {
      environment: "sandbox",
      provider: "flutterwave",
      providerSettlementId,
      currency: "NGN",
      grossAmountMinor: 1_000_000,
      netAmountMinor: 985_000,
      feeAmountMinor: 15_000,
      providerStatus: "settled",
      status: "settled",
      destination: "bank_account",
      members: [], // the provider told us a total and nothing else
      raw: { note: "aggregate with no membership" },
    });

    expect(settlement.membershipDisclosed).toBe(false);
    expect(settlement.posted).toBe(0);

    // Stored — so it is not lost, and a bank reconciliation can still use it.
    const stored = await database.query<{ net_amount_minor: string }>(
      `SELECT net_amount_minor::text FROM collect.settlements WHERE provider_settlement_id = $1`,
      [providerSettlementId],
    );
    expect(stored.length).toBe(1);
    // But nothing attributed and nothing posted: attributing a lump without the provider
    // saying how would assume a settlement structure we have not confirmed.
    const items = await database.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM collect.settlement_items si
         JOIN collect.settlements s ON s.id = si.settlement_id
        WHERE s.provider_settlement_id = $1`,
      [providerSettlementId],
    );
    expect(Number(items[0]!.count)).toBe(0);
    expect(await balanceMinor()).toBe(balanceBefore);
  });

  it("is idempotent — re-recording the same settlement posts nothing further", async () => {
    const credited = await creditOne();
    const providerSettlementId = `stl_idem_${(sequence += 1)}`;
    const input = {
      environment: "sandbox" as const,
      provider: "flutterwave",
      providerSettlementId,
      currency: "NGN" as const,
      grossAmountMinor: QUOTED_TRANSFER_MINOR,
      netAmountMinor: PAYABLE_MINOR,
      feeAmountMinor: PROVIDER_FEE_MINOR,
      providerStatus: "settled",
      status: "settled" as const,
      destination: "bank_account" as const,
      members: [
        {
          providerTransactionId: credited.providerTransactionId,
          grossAmountMinor: QUOTED_TRANSFER_MINOR,
          feeAmountMinor: PROVIDER_FEE_MINOR,
          netAmountMinor: PAYABLE_MINOR,
        },
      ],
      raw: {},
    };

    const first = await recordSettlement(database.collect, input);
    expect(first.posted).toBe(1);

    const second = await recordSettlement(database.collect, input);
    // Same settlement row, and no second posting — a retried sync cannot double-count.
    expect(second.publicId).toBe(first.publicId);
    expect(second.posted).toBe(0);

    const groups = await database.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM collect.ledger_transactions
        WHERE transaction_id = $1 AND entry_type = 'settlement'`,
      [credited.transactionId],
    );
    expect(Number(groups[0]!.count)).toBe(1);
  });

  it("skips a member naming a transaction we do not hold, rather than inventing one", async () => {
    const providerSettlementId = `stl_unknown_${(sequence += 1)}`;
    const settlement = await recordSettlement(database.collect, {
      environment: "sandbox",
      provider: "flutterwave",
      providerSettlementId,
      currency: "NGN",
      grossAmountMinor: 200_000,
      netAmountMinor: 197_000,
      feeAmountMinor: 3_000,
      providerStatus: "settled",
      status: "settled",
      destination: "bank_account",
      members: [
        {
          providerTransactionId: "flw_we_have_never_seen_this",
          grossAmountMinor: 200_000,
          feeAmountMinor: 3_000,
          netAmountMinor: 197_000,
        },
      ],
      raw: {},
    });
    // Membership WAS disclosed, but it names something we cannot resolve — so nothing is
    // posted for it. It will surface as `missing_locally` in reconciliation, which is the
    // honest place for it.
    expect(settlement.posted).toBe(0);
  });
});

describe("the ledger survives the whole reconciliation and settlement pass", () => {
  it("has no unbalanced group after every run and posting above", async () => {
    const unbalanced = await database.query<{ id: number }>(
      `SELECT lt.id
         FROM collect.ledger_transactions lt
         JOIN collect.ledger_entries e ON e.ledger_transaction_id = lt.id
        GROUP BY lt.id
       HAVING coalesce(sum(CASE WHEN e.direction = 'debit'  THEN e.amount_minor END), 0)
           <> coalesce(sum(CASE WHEN e.direction = 'credit' THEN e.amount_minor END), 0)`,
    );
    expect(unbalanced).toEqual([]);
    const total = await database.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM collect.ledger_entries`,
    );
    expect(Number(total[0]!.count)).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// What still cannot be verified, and why
// ---------------------------------------------------------------------------

describe("end-to-end paths that need real provider access", () => {
  blockedTest(
    "FLW-CRED",
    "reconciles a window against a LIVE provider listing rather than an injected one",
    async () => {
      /*
       * Everything above injects `providerRecords`. The live path calls
       * `provider.listCollections(window)`, which needs sandbox credentials. When
       * FLW-CRED is resolved this becomes: build the provider from the registry, pull the
       * window, and hand the result to the same `recordReconciliationRun` proven above.
       */
      expect.fail(
        "Requires Flutterwave sandbox credentials so listCollections can reach the API.",
      );
    },
  );

  blockedTest(
    "FLW-SETTLEMENT-APPROVAL",
    "reads a REAL settlement report and reconciles it end to end",
    async () => {
      /*
       * `recordSettlement` is proven with a constructed settlement. What is unknown is the
       * real report's shape and — critically — whether it discloses membership. Until it
       * does, an aggregate stays stored-but-unposted, which is the behaviour asserted above.
       */
      expect.fail(
        "Requires settlement enablement and a real settlement report, including whether " +
          "membership (which transactions a settlement covers) is disclosed.",
      );
    },
  );

  blockedTest(
    "FLW-LIMITS-FEES",
    "confirms the settled provider fee equals the fee reported at collection",
    async () => {
      /*
       * The one number this whole design refuses to guess. At collection we post only the
       * provider's reported fee; at settlement the provider reveals what it actually took.
       * Whether those agree — and what the fee schedule for our account even is — is
       * unconfirmed, so this comparison cannot be made yet.
       */
      expect.fail(
        "Requires Flutterwave's confirmed fee schedule for our account so the collection " +
          "fee and the settled fee can be compared.",
      );
    },
  );

  /*
   * An ACTIVE test, deliberately.
   *
   * Vitest skips a file whose every test is skipped — hooks included — so a suite made only
   * of blocked tests would report nothing at all, which is the exact failure this harness
   * exists to prevent.
   */
  it("reports the end-to-end paths that remain blocked", () => {
    const registry = blockedRegistry();
    expect(registry.length).toBeGreaterThanOrEqual(3);
    const known = new Set<string>(BLOCKER_IDS);
    for (const entry of registry) {
      expect(known.has(entry.blocker), `${entry.blocker} is not a known blocker id`).toBe(true);
      expect(entry.description.length).toBeGreaterThan(10);
    }
    // eslint-disable-next-line no-console
    console.warn(blockedSummary());
  });
});

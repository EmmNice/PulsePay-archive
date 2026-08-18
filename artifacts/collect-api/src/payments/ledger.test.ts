/**
 * Ledger and fee tests, against real Postgres.
 *
 * The database enforces the one property that matters — a group must balance — so these
 * tests are as much about proving the postings actually commit through that trigger as
 * about the figures. The recurring theme is the provider fee: it is used only where the
 * provider reported it, never invented, per `FLW-LIMITS-FEES`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { type TestDatabase, captureError, createTestDatabase, seedBusiness } from "../__tests__/support/database.js";
import { ACCOUNTS, computePlatformFee, merchantBalance, postCollectionCredit } from "./ledger.js";
import { fromDecimalString, fromMinor } from "../money/index.js";
import * as schema from "../db/schema/index.js";

const ngn = (value: string) => fromDecimalString(value, "NGN");

let database: TestDatabase;
let businessId: number;
let sequence = 0;

beforeAll(async () => {
  database = await createTestDatabase();
  businessId = await seedBusiness(database, { legalName: "Ledger Merchant" });
}, 60_000);

afterAll(async () => {
  await database?.close();
});

/** A minimal successful transaction row to attach a posting to. */
async function seedTransaction(): Promise<number> {
  sequence += 1;
  const tag = `lg${sequence}`;
  const payment = await database.query<{ id: number }>(
    `INSERT INTO collect.payments (public_id, business_id, environment, reference, amount_minor, currency, status)
     VALUES ($1, $2, 'sandbox', $3, 500000, 'NGN', 'succeeded') RETURNING id`,
    [`pay_${tag}`, businessId, `REF-${tag}`],
  );
  const txn = await database.query<{ id: number }>(
    `INSERT INTO collect.transactions
       (public_id, business_id, environment, payment_id, pulsepay_reference, status,
        currency, gross_amount_minor, provider, provider_transaction_id, completed_at, meta)
     VALUES ($1, $2, 'sandbox', $3, $4, 'successful', 'NGN', 500000, 'flutterwave', $5, now(), '{}'::jsonb)
     RETURNING id`,
    [`txn_${tag}`, businessId, payment[0]!.id, `PPC-${tag}`, `flw_${tag}`],
  );
  return txn[0]!.id;
}

async function post(input: {
  transactionId: number;
  gross: string;
  providerFee: string | null;
}): Promise<Awaited<ReturnType<typeof postCollectionCredit>>> {
  return database.collect.withTenant({ businessId, environment: "sandbox" }, ({ tx }) =>
    postCollectionCredit(tx, {
      businessId,
      environment: "sandbox",
      transactionId: input.transactionId,
      provider: "flutterwave",
      gross: ngn(input.gross),
      providerFeeReported: input.providerFee === null ? null : ngn(input.providerFee),
      method: "bank_transfer",
      providerReference: "REF",
      providerSessionRef: "SESSION",
      now: new Date(),
    }),
  );
}

const balance = () =>
  database.collect.withTenant({ businessId, environment: "sandbox" }, ({ tx }) =>
    merchantBalance(tx, businessId, "sandbox", "NGN"),
  );

async function entriesFor(transactionId: number) {
  return database.query<{ code: string; direction: string; amount_minor: number }>(
    `SELECT a.code, e.direction, e.amount_minor
       FROM collect.ledger_entries e
       JOIN collect.ledger_transactions lt ON lt.id = e.ledger_transaction_id
       JOIN collect.ledger_accounts a ON a.id = e.ledger_account_id
      WHERE lt.transaction_id = $1
      ORDER BY a.code`,
    [transactionId],
  );
}

describe("posting a collection with no fees", () => {
  it("credits the whole gross to the merchant payable", async () => {
    const txnId = await seedTransaction();
    const result = await post({ transactionId: txnId, gross: "5000.00", providerFee: null });

    expect(result.merchantPayable.minor).toBe(500_000);
    expect(result.platformFee.minor).toBe(0);
    // No provider fee reported → flagged for settlement reconciliation, not invented.
    expect(result.providerFeeUnreconciled).toBe(true);
  });

  it("posts a balanced two-line group", async () => {
    const txnId = await seedTransaction();
    await post({ transactionId: txnId, gross: "5000.00", providerFee: null });
    const entries = await entriesFor(txnId);

    // Dr provider_clearing 5000, Cr merchant_payable 5000. No fee line.
    expect(entries).toEqual([
      { code: "merchant_payable", direction: "credit", amount_minor: 500_000 },
      { code: "provider_clearing", direction: "debit", amount_minor: 500_000 },
    ]);
  });

  it("moves the merchant balance by the credited amount", async () => {
    const before = await balance();
    const txnId = await seedTransaction();
    await post({ transactionId: txnId, gross: "5000.00", providerFee: null });
    const after = await balance();
    expect(after.minor - before.minor).toBe(500_000);
  });
});

describe("posting with a provider-reported fee", () => {
  it("clears only what the provider will settle, net of its reported fee", async () => {
    /*
     * The provider keeps its fee, settling gross − fee to us. So `provider_clearing` — our
     * receivable — is gross − fee, and the merchant payable is that minus our platform fee
     * (here zero). The fee figure is the provider's REPORTED one, not a computed guess.
     */
    const txnId = await seedTransaction();
    const result = await post({ transactionId: txnId, gross: "5000.00", providerFee: "70.00" });

    expect(result.providerFee.minor).toBe(7_000);
    expect(result.merchantPayable.minor).toBe(493_000);
    expect(result.providerFeeUnreconciled).toBe(false);

    const entries = await entriesFor(txnId);
    const clearing = entries.find((e) => e.code === "provider_clearing");
    expect(clearing).toMatchObject({ direction: "debit", amount_minor: 493_000 });
  });

  it("records the provider fee as provider-reported in the fee breakdown", async () => {
    const txnId = await seedTransaction();
    await post({ transactionId: txnId, gross: "5000.00", providerFee: "70.00" });
    const fees = await database.query<{ fee_type: string; source: string; amount_minor: number }>(
      `SELECT fee_type, source, amount_minor FROM collect.transaction_fees WHERE transaction_id = $1`,
      [txnId],
    );
    expect(fees).toContainEqual({
      fee_type: "provider_fee",
      source: "provider_reported",
      amount_minor: 7_000,
    });
  });
});

describe("the platform fee", () => {
  async function seedFeeRule(input: {
    percentageBp?: number;
    flatMinor?: number;
    capMinor?: number;
    calculation: "percentage" | "flat" | "percentage_plus_flat";
  }): Promise<void> {
    sequence += 1;
    await database.query(
      `INSERT INTO collect.fee_rules
         (public_id, business_id, environment, currency, payment_method_code, calculation,
          percentage_bp, flat_minor, cap_minor, bearer, effective_from)
       VALUES ($1, $2, 'sandbox', 'NGN', 'bank_transfer', $3, $4, $5, $6, 'merchant', now() - interval '1 day')`,
      [
        `fee_${sequence}`,
        businessId,
        input.calculation,
        input.percentageBp ?? null,
        input.flatMinor ?? null,
        input.capMinor ?? null,
      ],
    );
  }

  it("is computed from a configured rule in integer basis points", async () => {
    // 1.5% of ₦10,000 = ₦150. Basis points, never a float.
    await seedFeeRule({ calculation: "percentage", percentageBp: 150 });
    const txnId = await seedTransaction();
    const result = await post({ transactionId: txnId, gross: "10000.00", providerFee: null });
    expect(result.platformFee.minor).toBe(15_000);
    // Merchant nets gross − platform fee (no provider fee reported here).
    expect(result.merchantPayable.minor).toBe(985_000);
  });

  it("posts the platform fee as revenue, in a balanced three-line group", async () => {
    await seedFeeRule({ calculation: "percentage", percentageBp: 150 });
    const txnId = await seedTransaction();
    await post({ transactionId: txnId, gross: "10000.00", providerFee: null });
    const entries = await entriesFor(txnId);
    const byCode = Object.fromEntries(entries.map((e) => [e.code, e]));
    expect(byCode.provider_clearing).toMatchObject({ direction: "debit", amount_minor: 1_000_000 });
    expect(byCode.platform_fee_revenue).toMatchObject({ direction: "credit", amount_minor: 15_000 });
    expect(byCode.merchant_payable).toMatchObject({ direction: "credit", amount_minor: 985_000 });
  });

  it("honours a cap", async () => {
    // 1% of ₦100,000 would be ₦1,000, capped at ₦200.
    await seedFeeRule({ calculation: "percentage", percentageBp: 100, capMinor: 20_000 });
    const txnId = await seedTransaction();
    const result = await post({ transactionId: txnId, gross: "100000.00", providerFee: null });
    expect(result.platformFee.minor).toBe(20_000);
  });

  it("is zero when no rule is configured — never a guessed rate", async () => {
    // A merchant we have not configured a fee for is charged nothing, not a default.
    const other = await seedBusiness(database, { legalName: "No Fee Merchant" });
    const otherTxn = await database.query<{ id: number }>(
      `WITH p AS (
         INSERT INTO collect.payments (public_id, business_id, environment, reference, amount_minor, currency, status)
         VALUES ($1, $2, 'sandbox', $3, 500000, 'NGN', 'succeeded') RETURNING id
       )
       INSERT INTO collect.transactions
         (public_id, business_id, environment, payment_id, pulsepay_reference, status, currency,
          gross_amount_minor, provider, provider_transaction_id, completed_at, meta)
       SELECT $4, $2, 'sandbox', p.id, $5, 'successful', 'NGN', 500000, 'flutterwave', $6, now(), '{}'::jsonb FROM p
       RETURNING id`,
      [`pay_nf${sequence}`, other, `REF-nf${sequence}`, `txn_nf${sequence}`, `PPC-nf${sequence}`, `flw_nf${sequence}`],
    );
    const result = await database.collect.withTenant({ businessId: other, environment: "sandbox" }, ({ tx }) =>
      postCollectionCredit(tx, {
        businessId: other,
        environment: "sandbox",
        transactionId: otherTxn[0]!.id,
        provider: "flutterwave",
        gross: ngn("5000.00"),
        providerFeeReported: null,
        method: "bank_transfer",
        providerReference: "R",
        providerSessionRef: "S",
        now: new Date(),
      }),
    );
    expect(result.platformFee.minor).toBe(0);
  });
});

describe("the database enforces balance", () => {
  it("refuses an unbalanced group even if the application tries", async () => {
    /*
     * The backstop. A bug that posted a lopsided group must not commit — the deferred
     * trigger rejects it at commit. This posts a debit with no matching credit directly and
     * expects the transaction to be refused.
     */
    const txnId = await seedTransaction();
    const error = await captureError(() =>
      database.collect.withTenant({ businessId, environment: "sandbox" }, async ({ tx }) => {
        const account = await tx
          .insert(schema.ledgerAccounts)
          .values({
            publicId: `lac_bad${(sequence += 1)}`,
            businessId,
            environment: "sandbox",
            code: "provider_clearing",
            kind: "asset",
            currency: "NGN",
            displayName: "x",
          })
          .onConflictDoNothing()
          .returning({ id: schema.ledgerAccounts.id });
        const accountId =
          account[0]?.id ??
          (
            await tx
              .select({ id: schema.ledgerAccounts.id })
              .from(schema.ledgerAccounts)
              .where(
                and(
                  eq(schema.ledgerAccounts.businessId, businessId),
                  eq(schema.ledgerAccounts.code, "provider_clearing"),
                  eq(schema.ledgerAccounts.currency, "NGN"),
                ),
              )
              .limit(1)
          )[0]!.id;

        const group = await tx
          .insert(schema.ledgerTransactions)
          .values({
            publicId: `ltx_bad${sequence}`,
            businessId,
            environment: "sandbox",
            entryType: "adjustment",
            currency: "NGN",
            description: "deliberately unbalanced",
          })
          .returning({ id: schema.ledgerTransactions.id });

        await tx.insert(schema.ledgerEntries).values({
          ledgerTransactionId: group[0]!.id,
          businessId,
          environment: "sandbox",
          ledgerAccountId: accountId,
          direction: "debit",
          amountMinor: 12_345,
          currency: "NGN",
          entryType: "adjustment",
        });
        // No matching credit. Commit must be refused.
      }),
    );
    expect(error.message).toMatch(/does not balance/);
  });
});

describe("re-posting is idempotent", () => {
  it("does not double-post if a collection group already exists", async () => {
    /*
     * A transaction is credited once, but a re-entry must not double the merchant's
     * balance. The posting is keyed on an existing collection group for the transaction.
     */
    const txnId = await seedTransaction();
    await post({ transactionId: txnId, gross: "5000.00", providerFee: null });
    const afterFirst = await balance();
    await post({ transactionId: txnId, gross: "5000.00", providerFee: null });
    const afterSecond = await balance();
    expect(afterSecond.minor).toBe(afterFirst.minor);

    const groups = await database.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM collect.ledger_transactions WHERE transaction_id = $1 AND entry_type = 'collection'`,
      [txnId],
    );
    expect(groups[0]!.n).toBe(1);
  });
});

describe("computePlatformFee in isolation", () => {
  it("returns zero with no rule, without touching the provider fee", async () => {
    const fresh = await seedBusiness(database, { legalName: "Fresh" });
    const fee = await database.collect.withTenant({ businessId: fresh, environment: "sandbox" }, ({ tx }) =>
      computePlatformFee(tx, {
        businessId: fresh,
        environment: "sandbox",
        currency: "NGN",
        method: "bank_transfer",
        gross: fromMinor(1_000_000, "NGN"),
        now: new Date(),
      }),
    );
    expect(fee.amount.minor).toBe(0);
    expect(fee.ruleId).toBeNull();
  });
});

/**
 * Fees and the double-entry ledger.
 *
 * A merchant's balance is not a stored number that a bug can drift — it is DERIVED from
 * `ledger_entries`, and every credit posts a balanced group in the same transaction as
 * the state change that warrants it. The database's deferred `assert_ledger_balanced`
 * trigger refuses a group whose debits do not equal its credits, so an unbalanced posting
 * cannot be committed even by a bug in this file.
 *
 * TWO KINDS OF FEE, HANDLED DIFFERENTLY ON PURPOSE
 *
 *   · The PLATFORM fee is ours. It comes from a configured `fee_rules` row and is computed
 *     in integer basis points and minor units. If no rule applies, it is ZERO — we never
 *     invent a rate.
 *   · The PROVIDER fee is Flutterwave's, and its schedule for our account is unconfirmed
 *     (`FLW-LIMITS-FEES`). So it is NEVER computed or assumed here. The only provider-fee
 *     figure used is the one the provider REPORTED on the verify (`verified.providerFee`).
 *     If the provider reported none, none is posted, and the true figure is reconciled at
 *     settlement (Phase 10) rather than guessed now.
 *
 * WHY THE ACCOUNTS ARE PER-MERCHANT
 *
 *   `ledger_accounts` is a tenant table, so a row with a NULL `business_id` (a
 *   platform-wide account) is invisible to the `collect_app` role that runs the credit —
 *   row-level security would block the posting. Making every account per-merchant keeps
 *   the credit under `collect_app` with RLS intact, and makes a merchant's balance a
 *   naturally tenant-isolated query over their own entries. Platform-wide revenue is a
 *   service-role aggregate across merchants, which is an admin concern, not this path's.
 */
import { and, desc, eq, gt, isNull, lte, or, sql } from "drizzle-orm";
import type { CollectTx } from "../db/client.js";
import type { DataEnvironment } from "../config/env.js";
import {
  type CurrencyCode,
  type Money,
  applyRate,
  fromMinor,
  greaterThan,
  isNegative,
  max as maxMoney,
  min as minMoney,
  subtract,
  zero,
} from "../money/index.js";
import { newPublicId } from "../db/ids.js";
import * as schema from "../db/schema/index.js";

/** The chart of accounts, per merchant, per currency. */
export const ACCOUNTS = {
  /** Our receivable from the provider for this merchant's collections. */
  providerClearing: { code: "provider_clearing", kind: "asset" as const },
  /** What we owe the merchant. Their balance is derived from this account. */
  merchantPayable: { code: "merchant_payable", kind: "liability" as const },
  /** The platform fee earned from this merchant. */
  platformFeeRevenue: { code: "platform_fee_revenue", kind: "revenue" as const },
  /** Funds the provider has actually settled to our bank, out of provider_clearing. */
  settledCash: { code: "settled_cash", kind: "asset" as const },
  /** The provider's own fee, revealed at settlement. */
  providerFeeExpense: { code: "provider_fee_expense", kind: "expense" as const },
} as const;

type AccountSpec = (typeof ACCOUNTS)[keyof typeof ACCOUNTS];

/**
 * Find or create a per-merchant account.
 *
 * Idempotent under the `(business_id, environment, code, currency)` unique index: a
 * concurrent create loses the insert race and is resolved by the re-select, so two
 * requests crediting a merchant at once cannot produce two payable accounts.
 */
async function accountId(
  tx: CollectTx,
  businessId: number,
  environment: DataEnvironment,
  spec: AccountSpec,
  currency: CurrencyCode,
): Promise<number> {
  const existing = await tx
    .select({ id: schema.ledgerAccounts.id })
    .from(schema.ledgerAccounts)
    .where(
      and(
        eq(schema.ledgerAccounts.businessId, businessId),
        eq(schema.ledgerAccounts.environment, environment),
        eq(schema.ledgerAccounts.code, spec.code),
        eq(schema.ledgerAccounts.currency, currency),
      ),
    )
    .limit(1);
  if (existing[0]) return existing[0].id;

  const inserted = await tx
    .insert(schema.ledgerAccounts)
    .values({
      publicId: newPublicId("ledgerAccount"),
      businessId,
      environment,
      code: spec.code,
      kind: spec.kind,
      currency,
      displayName: spec.code.replace(/_/g, " "),
    })
    .onConflictDoNothing({
      target: [
        schema.ledgerAccounts.businessId,
        schema.ledgerAccounts.environment,
        schema.ledgerAccounts.code,
        schema.ledgerAccounts.currency,
      ],
      // The unique index for per-merchant accounts is PARTIAL (`WHERE business_id IS NOT
      // NULL`, since platform accounts have their own index), and ON CONFLICT can only
      // infer a partial index when given its predicate.
      where: sql`${schema.ledgerAccounts.businessId} IS NOT NULL`,
    })
    .returning({ id: schema.ledgerAccounts.id });
  if (inserted[0]) return inserted[0].id;

  // Lost the race: the row now exists, so read it.
  const reread = await tx
    .select({ id: schema.ledgerAccounts.id })
    .from(schema.ledgerAccounts)
    .where(
      and(
        eq(schema.ledgerAccounts.businessId, businessId),
        eq(schema.ledgerAccounts.environment, environment),
        eq(schema.ledgerAccounts.code, spec.code),
        eq(schema.ledgerAccounts.currency, currency),
      ),
    )
    .limit(1);
  return reread[0]!.id;
}

export interface ComputedFee {
  readonly amount: Money;
  readonly ruleId: number | null;
  readonly note: string;
}

/**
 * Compute the platform fee for a collection from configured rules.
 *
 * Reads only the merchant's own `fee_rules` — a platform-default rule has a NULL
 * `business_id` and is invisible to `collect_app`, so platform-wide defaults are a
 * service-role concern deferred to a later phase. With no applicable rule the fee is
 * ZERO, which is the correct default: we do not invent a rate, and a merchant we have not
 * configured a fee for is charged nothing rather than a guess.
 *
 * The provider fee is deliberately NOT an input here. It is provider-reported and handled
 * separately, per `FLW-LIMITS-FEES`.
 */
export async function computePlatformFee(
  tx: CollectTx,
  input: {
    readonly businessId: number;
    readonly environment: DataEnvironment;
    readonly currency: CurrencyCode;
    readonly method: string | null;
    readonly gross: Money;
    readonly now: Date;
  },
): Promise<ComputedFee> {
  const rules = await tx
    .select()
    .from(schema.feeRules)
    .where(
      and(
        eq(schema.feeRules.businessId, input.businessId),
        eq(schema.feeRules.environment, input.environment),
        eq(schema.feeRules.currency, input.currency),
        lte(schema.feeRules.effectiveFrom, input.now),
        or(isNull(schema.feeRules.effectiveTo), gt(schema.feeRules.effectiveTo, input.now)),
        // A rule scoped to this method, or a method-agnostic rule.
        or(
          isNull(schema.feeRules.paymentMethodCode),
          input.method ? eq(schema.feeRules.paymentMethodCode, input.method) : sql`false`,
        ),
      ),
    )
    // A method-specific rule wins over a method-agnostic one; among equals, the newest.
    .orderBy(desc(schema.feeRules.paymentMethodCode), desc(schema.feeRules.effectiveFrom))
    .limit(1);

  const rule = rules[0];
  if (!rule) {
    return { amount: zero(input.currency), ruleId: null, note: "No fee rule; platform fee is zero." };
  }

  let fee = zero(input.currency);
  if (rule.calculation === "percentage" || rule.calculation === "percentage_plus_flat") {
    if (rule.percentageBp !== null) fee = applyRate(input.gross, rule.percentageBp);
  }
  if (rule.calculation === "flat" || rule.calculation === "percentage_plus_flat") {
    if (rule.flatMinor !== null) {
      fee = { minor: fee.minor + rule.flatMinor, currency: input.currency };
    }
  }

  // Floor then cap, both configured by the same rule. Floor first so a cap below the floor
  // is not silently defeated by applying them the other way round.
  if (rule.floorMinor !== null) fee = maxMoney(fee, fromMinor(rule.floorMinor, input.currency));
  if (rule.capMinor !== null) fee = minMoney(fee, fromMinor(rule.capMinor, input.currency));

  return { amount: fee, ruleId: rule.id, note: `Fee rule ${rule.publicId}.` };
}

export interface CollectionPosting {
  readonly businessId: number;
  readonly environment: DataEnvironment;
  readonly transactionId: number;
  readonly provider: string;
  readonly gross: Money;
  /** Provider-REPORTED fee from the verify. Null when the provider reported none. */
  readonly providerFeeReported: Money | null;
  readonly method: string | null;
  readonly providerReference: string | null;
  readonly providerSessionRef: string | null;
  readonly now: Date;
}

export interface PostingResult {
  readonly platformFee: Money;
  readonly providerFee: Money;
  readonly merchantPayable: Money;
  /** True when no provider fee was reported and settlement must reconcile it. */
  readonly providerFeeUnreconciled: boolean;
}

/**
 * Post the balanced group for a verified collection.
 *
 *   Dr provider_clearing      gross − providerFee   (what the provider will settle to us)
 *   Cr platform_fee_revenue   platformFee
 *   Cr merchant_payable       gross − providerFee − platformFee
 *
 * The group sums to zero, which the deferred trigger enforces at commit. `provider_clearing`
 * is the amount we expect the provider to actually settle — gross minus the provider's own
 * reported fee — so at settlement the sum of these debits is what we check the provider's
 * net against. When the provider reported no fee, `provider_clearing` is the full gross and
 * the posting is flagged so Phase 10 knows a provider fee is still to be reconciled.
 *
 * Idempotent per transaction: if a collection group already exists for this transaction,
 * it does nothing. A transaction is credited once, but a re-entry must not double-post.
 */
export async function postCollectionCredit(
  tx: CollectTx,
  input: CollectionPosting,
): Promise<PostingResult> {
  const currency = input.gross.currency;

  const already = await tx
    .select({ id: schema.ledgerTransactions.id })
    .from(schema.ledgerTransactions)
    .where(
      and(
        eq(schema.ledgerTransactions.transactionId, input.transactionId),
        eq(schema.ledgerTransactions.entryType, "collection"),
      ),
    )
    .limit(1);
  if (already[0]) {
    // Already posted. Return the figures from what exists rather than posting again.
    return await summarisePosting(tx, input.transactionId, currency);
  }

  const providerFee = input.providerFeeReported ?? zero(currency);
  const providerFeeUnreconciled = input.providerFeeReported === null;

  // What the provider will actually settle to us.
  const clearing = subtract(input.gross, providerFee);

  let platformFee = (
    await computePlatformFee(tx, {
      businessId: input.businessId,
      environment: input.environment,
      currency,
      method: input.method,
      gross: input.gross,
      now: input.now,
    })
  ).amount;

  /*
   * A fee can never exceed what is available to take it from. If a misconfigured rule
   * would push the merchant payable negative, the fee is clamped to the clearing amount
   * and the merchant nets zero rather than owing us money. This cannot happen with the
   * default (zero) fee; it guards a bad rule.
   */
  if (greaterThan(platformFee, clearing)) platformFee = clearing;

  const payable = subtract(clearing, platformFee);
  if (isNegative(payable)) {
    // Unreachable given the clamp above; a defensive assertion rather than a silent wrong
    // posting, because a negative payable would be money we claim a merchant owes us.
    throw new Error(
      `Refusing to post a negative merchant payable for transaction ${input.transactionId}.`,
    );
  }

  const [clearingId, payableId, revenueId] = await Promise.all([
    accountId(tx, input.businessId, input.environment, ACCOUNTS.providerClearing, currency),
    accountId(tx, input.businessId, input.environment, ACCOUNTS.merchantPayable, currency),
    accountId(tx, input.businessId, input.environment, ACCOUNTS.platformFeeRevenue, currency),
  ]);

  const group = await tx
    .insert(schema.ledgerTransactions)
    .values({
      publicId: newPublicId("ledgerTransaction"),
      businessId: input.businessId,
      environment: input.environment,
      entryType: "collection",
      currency,
      description: `Collection credit for transaction ${input.transactionId}.`,
      transactionId: input.transactionId,
    })
    .returning({ id: schema.ledgerTransactions.id });
  const groupId = group[0]!.id;

  const entries: (typeof schema.ledgerEntries.$inferInsert)[] = [
    {
      ledgerTransactionId: groupId,
      businessId: input.businessId,
      environment: input.environment,
      ledgerAccountId: clearingId,
      direction: "debit",
      amountMinor: clearing.minor,
      currency,
      entryType: "collection",
      provider: input.provider,
      providerReference: input.providerReference,
      providerSessionRef: input.providerSessionRef,
    },
    {
      ledgerTransactionId: groupId,
      businessId: input.businessId,
      environment: input.environment,
      ledgerAccountId: payableId,
      direction: "credit",
      amountMinor: payable.minor,
      currency,
      entryType: "collection",
      provider: input.provider,
      providerReference: input.providerReference,
    },
  ];
  // The fee-revenue line is added only when there is a fee, so a zero-fee collection posts
  // two lines rather than a pointless zero-amount third.
  if (platformFee.minor > 0) {
    entries.push({
      ledgerTransactionId: groupId,
      businessId: input.businessId,
      environment: input.environment,
      ledgerAccountId: revenueId,
      direction: "credit",
      amountMinor: platformFee.minor,
      currency,
      entryType: "platform_fee",
      provider: input.provider,
    });
  }

  await tx.insert(schema.ledgerEntries).values(entries);

  // The immutable per-transaction fee breakdown. `source` records provenance: a
  // provider-reported fee is stored as reported, a platform fee as calculated. Never
  // recomputed later.
  const feeRows: (typeof schema.transactionFees.$inferInsert)[] = [];
  if (platformFee.minor > 0) {
    feeRows.push({
      businessId: input.businessId,
      environment: input.environment,
      transactionId: input.transactionId,
      feeType: "platform_fee",
      amountMinor: platformFee.minor,
      currency,
      source: "platform_calculated",
    });
  }
  if (input.providerFeeReported !== null) {
    feeRows.push({
      businessId: input.businessId,
      environment: input.environment,
      transactionId: input.transactionId,
      feeType: "provider_fee",
      amountMinor: input.providerFeeReported.minor,
      currency,
      source: "provider_reported",
    });
  }
  if (feeRows.length > 0) await tx.insert(schema.transactionFees).values(feeRows);

  return { platformFee, providerFee, merchantPayable: payable, providerFeeUnreconciled };
}

async function summarisePosting(
  tx: CollectTx,
  transactionId: number,
  currency: CurrencyCode,
): Promise<PostingResult> {
  const fees = await tx
    .select({ feeType: schema.transactionFees.feeType, amountMinor: schema.transactionFees.amountMinor })
    .from(schema.transactionFees)
    .where(eq(schema.transactionFees.transactionId, transactionId));
  const platform = fees.find((f) => f.feeType === "platform_fee");
  const provider = fees.find((f) => f.feeType === "provider_fee");
  return {
    platformFee: fromMinor(platform?.amountMinor ?? 0, currency),
    providerFee: fromMinor(provider?.amountMinor ?? 0, currency),
    merchantPayable: zero(currency),
    providerFeeUnreconciled: !provider,
  };
}

/**
 * Post the ledger movement for a settled transaction.
 *
 * Settlement does not change what we owe the merchant — that was accrued at collection.
 * It moves OUR asset: the provider hands over money that was sitting in `provider_clearing`
 * and it becomes `settled_cash`, with the provider's now-known fee posted as an expense.
 *
 *   Dr settled_cash          net       (what the provider actually settled)
 *   Dr provider_fee_expense  fee       (the provider's fee, now revealed)
 *   Cr provider_clearing     net + fee (clearing this transaction's receivable)
 *
 * The figures are the SETTLEMENT's own provider-reported values, not assumptions — this
 * is where the provider fee left unreconciled at collection is finally reconciled. It is
 * posted per transaction, which requires the settlement to disclose membership; a
 * settlement with no membership is stored but not posted, per `FLW-SETTLEMENT-APPROVAL`.
 *
 * Idempotent per (transaction, settlement): a settlement group already posted for the
 * transaction is not posted again.
 */
export async function postSettlementForTransaction(
  tx: CollectTx,
  input: {
    readonly businessId: number;
    readonly environment: DataEnvironment;
    readonly transactionId: number;
    readonly settlementId: number;
    readonly provider: string;
    readonly netSettled: Money;
    readonly providerFee: Money;
  },
): Promise<void> {
  const currency = input.netSettled.currency;

  const already = await tx
    .select({ id: schema.ledgerTransactions.id })
    .from(schema.ledgerTransactions)
    .where(
      and(
        eq(schema.ledgerTransactions.transactionId, input.transactionId),
        eq(schema.ledgerTransactions.entryType, "settlement"),
      ),
    )
    .limit(1);
  if (already[0]) return;

  const cleared = { minor: input.netSettled.minor + input.providerFee.minor, currency };

  const [settledId, feeId, clearingId] = await Promise.all([
    accountId(tx, input.businessId, input.environment, ACCOUNTS.settledCash, currency),
    accountId(tx, input.businessId, input.environment, ACCOUNTS.providerFeeExpense, currency),
    accountId(tx, input.businessId, input.environment, ACCOUNTS.providerClearing, currency),
  ]);

  const group = await tx
    .insert(schema.ledgerTransactions)
    .values({
      publicId: newPublicId("ledgerTransaction"),
      businessId: input.businessId,
      environment: input.environment,
      entryType: "settlement",
      currency,
      description: `Settlement of transaction ${input.transactionId}.`,
      transactionId: input.transactionId,
      settlementId: input.settlementId,
    })
    .returning({ id: schema.ledgerTransactions.id });
  const groupId = group[0]!.id;

  const entries: (typeof schema.ledgerEntries.$inferInsert)[] = [
    {
      ledgerTransactionId: groupId,
      businessId: input.businessId,
      environment: input.environment,
      ledgerAccountId: settledId,
      direction: "debit",
      amountMinor: input.netSettled.minor,
      currency,
      entryType: "settlement",
      provider: input.provider,
    },
    {
      ledgerTransactionId: groupId,
      businessId: input.businessId,
      environment: input.environment,
      ledgerAccountId: clearingId,
      direction: "credit",
      amountMinor: cleared.minor,
      currency,
      entryType: "settlement",
      provider: input.provider,
    },
  ];
  if (input.providerFee.minor > 0) {
    entries.push({
      ledgerTransactionId: groupId,
      businessId: input.businessId,
      environment: input.environment,
      ledgerAccountId: feeId,
      direction: "debit",
      amountMinor: input.providerFee.minor,
      currency,
      entryType: "provider_fee",
      provider: input.provider,
    });
  }

  await tx.insert(schema.ledgerEntries).values(entries);
}

/**
 * A merchant's available balance in one currency, DERIVED from the ledger.
 *
 * Credits to the payable account increase what we owe; debits (payouts, refunds) reduce
 * it. There is no stored balance to drift from these entries — the sum IS the balance.
 */
export async function merchantBalance(
  tx: CollectTx,
  businessId: number,
  environment: DataEnvironment,
  currency: CurrencyCode,
): Promise<Money> {
  const rows = await tx
    .select({
      direction: schema.ledgerEntries.direction,
      total: sql<string>`COALESCE(SUM(${schema.ledgerEntries.amountMinor}), 0)`,
    })
    .from(schema.ledgerEntries)
    .innerJoin(
      schema.ledgerAccounts,
      eq(schema.ledgerAccounts.id, schema.ledgerEntries.ledgerAccountId),
    )
    .where(
      and(
        eq(schema.ledgerEntries.businessId, businessId),
        eq(schema.ledgerEntries.environment, environment),
        eq(schema.ledgerEntries.currency, currency),
        eq(schema.ledgerAccounts.code, ACCOUNTS.merchantPayable.code),
      ),
    )
    .groupBy(schema.ledgerEntries.direction);

  let credits = 0;
  let debits = 0;
  for (const row of rows) {
    if (row.direction === "credit") credits = Number(row.total);
    else debits = Number(row.total);
  }
  return fromMinor(credits - debits, currency);
}

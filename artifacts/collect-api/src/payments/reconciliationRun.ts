/**
 * Running and recording a reconciliation.
 *
 * The classifier in `reconciliation.ts` is pure; this is the I/O around it. It is a
 * SERVICE operation — reconciliation spans every merchant and reads the provider's
 * account-wide listing, so it runs under `collect_service`, not a tenant scope.
 *
 * WHAT IT PERSISTS
 *
 *   · A `reconciliation_runs` row: the window, the counts, the signed amount delta, and
 *     the full findings as JSON — a durable, queryable record of what was checked and
 *     what was found.
 *   · A `payment_discrepancies` row for each ATTRIBUTABLE finding (one tied to a local
 *     transaction and its business), so a disagreement becomes an item in a merchant's
 *     queue rather than a line in a log. A finding with no local record — money the
 *     provider has that we cannot attribute — stays in the run's findings JSON, because
 *     `payment_discrepancies` requires a business and there is none to name.
 *
 * The provider listing is INJECTED. Reading it live needs credentials (`FLW-CRED`), so
 * the live pull is a blocked test; everything here is exercised with a doubles-provided
 * listing, which is the whole point of keeping the classifier pure.
 */
import { and, gte, isNotNull, lte } from "drizzle-orm";
import { eq } from "drizzle-orm";
import type { CollectDatabase } from "../db/client.js";
import type { DataEnvironment } from "../config/env.js";
import type { CurrencyCode } from "../money/index.js";
import { newPublicId } from "../db/ids.js";
import * as schema from "../db/schema/index.js";
import {
  type Finding,
  type LocalRecord,
  type ProviderRecord,
  type ReconResult,
  findingToDiscrepancyKind,
  reconcile,
} from "./reconciliation.js";

/**
 * Load the local transactions in a window that can be reconciled.
 *
 * Only those with a provider transaction id — a transaction that never reached a provider
 * outcome has nothing to compare against and is the expiry sweep's concern, not this one.
 */
export async function loadLocalRecords(
  db: CollectDatabase,
  environment: DataEnvironment,
  windowStart: Date,
  windowEnd: Date,
): Promise<LocalRecord[]> {
  return db.withService(async ({ tx }) => {
    const rows = await tx
      .select({
        transactionId: schema.transactions.id,
        businessId: schema.transactions.businessId,
        providerTransactionId: schema.transactions.providerTransactionId,
        amountMinor: schema.transactions.grossAmountMinor,
        currency: schema.transactions.currency,
        status: schema.transactions.status,
      })
      .from(schema.transactions)
      .where(
        and(
          eq(schema.transactions.environment, environment),
          isNotNull(schema.transactions.providerTransactionId),
          gte(schema.transactions.createdAt, windowStart),
          lte(schema.transactions.createdAt, windowEnd),
        ),
      );
    return rows.map((r) => ({
      transactionId: r.transactionId,
      businessId: r.businessId,
      providerTransactionId: r.providerTransactionId,
      amountMinor: r.amountMinor,
      currency: r.currency as CurrencyCode,
      status: r.status as LocalRecord["status"],
    }));
  });
}

export interface ReconciliationRunResult {
  readonly publicId: string;
  readonly result: ReconResult;
}

/**
 * Reconcile a window against a provider listing and record the outcome.
 *
 * Idempotent in effect on the discrepancy queue: a finding already recorded open for the
 * same transaction and kind is not duplicated, so re-running a window does not pile up
 * copies of the same unresolved disagreement.
 */
export async function recordReconciliationRun(
  db: CollectDatabase,
  input: {
    readonly environment: DataEnvironment;
    readonly provider: string;
    readonly windowStart: Date;
    readonly windowEnd: Date;
    readonly providerRecords: readonly ProviderRecord[];
    readonly now?: Date;
  },
): Promise<ReconciliationRunResult> {
  const now = input.now ?? new Date();
  const local = await loadLocalRecords(db, input.environment, input.windowStart, input.windowEnd);
  const result = reconcile(input.providerRecords, local);

  const publicId = newPublicId("reconciliationRun");

  await db.withService(async ({ tx }) => {
    await tx.insert(schema.reconciliationRuns).values({
      publicId,
      environment: input.environment,
      provider: input.provider,
      windowStart: input.windowStart,
      windowEnd: input.windowEnd,
      status: "completed",
      providerCount: result.providerCount,
      localCount: result.localCount,
      missingCount: result.missingCount,
      duplicateCount: result.duplicateCount,
      reversedCount: result.reversedCount,
      amountMismatchCount: result.amountMismatchCount,
      amountDeltaMinor: result.amountDeltaMinor,
      currency: result.currency,
      findings: result.findings,
      finishedAt: now,
    });

    for (const finding of result.findings) {
      await persistFinding(tx, finding, { ...input, currency: result.currency ?? "NGN" }, now);
    }
  });

  return { publicId, result };
}

/**
 * Turn an attributable finding into a discrepancy queue item.
 *
 * A finding with no business (money the provider has that we cannot attribute) is left in
 * the run's findings JSON: `payment_discrepancies` requires a business_id, and inventing
 * one to satisfy the column would be worse than leaving the item in the run record where
 * an operator reviews it.
 */
async function persistFinding(
  tx: Parameters<Parameters<CollectDatabase["withService"]>[0]>[0]["tx"],
  finding: Finding,
  input: { readonly provider: string; readonly environment: DataEnvironment; readonly currency: string },
  now: Date,
): Promise<void> {
  if (finding.businessId === null) return;

  // Do not stack duplicates: if an open discrepancy of this kind already exists for this
  // transaction, leave it. Re-running a window is expected and must not multiply items.
  if (finding.transactionId !== null) {
    const existing = await tx
      .select({ id: schema.paymentDiscrepancies.id })
      .from(schema.paymentDiscrepancies)
      .where(
        and(
          eq(schema.paymentDiscrepancies.transactionId, finding.transactionId),
          eq(
            schema.paymentDiscrepancies.kind,
            findingToDiscrepancyKind(finding.kind) as (typeof schema.discrepancyKindEnum.enumValues)[number],
          ),
          eq(schema.paymentDiscrepancies.state, "open"),
        ),
      )
      .limit(1);
    if (existing[0]) return;
  }

  await tx.insert(schema.paymentDiscrepancies).values({
    publicId: newPublicId("discrepancy"),
    businessId: finding.businessId,
    environment: input.environment,
    transactionId: finding.transactionId,
    provider: input.provider,
    providerTransactionId: finding.providerTransactionId,
    kind: findingToDiscrepancyKind(finding.kind) as (typeof schema.discrepancyKindEnum.enumValues)[number],
    // Reconciliation findings are structural, not amount comparisons of the underpaid /
    // overpaid kind, so the amount columns stay null (the CHECK requires them only for
    // underpaid / overpaid). The figures are in the detail and the run record.
    expectedAmountMinor: null,
    actualAmountMinor: null,
    currency: input.currency,
    detail: finding.detail,
    payload: {
      providerAmountMinor: finding.providerAmountMinor,
      localAmountMinor: finding.localAmountMinor,
      source: "reconciliation",
    },
    createdAt: now,
    updatedAt: now,
  });
}

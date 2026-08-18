/**
 * Recording provider settlements.
 *
 * A settlement is the provider telling us it has moved money to our bank. Recording one
 * does two things: it stores the settlement (a durable record to reconcile a bank
 * statement against), and — WHERE the provider discloses which transactions it covers —
 * it marks those transactions settled and posts the asset movement from provider_clearing
 * to settled_cash.
 *
 * WHAT IS DELIBERATELY CONDITIONAL ON MEMBERSHIP
 *
 *   Flutterwave's settlement structure for our account is unconfirmed (`FLW-SETTLEMENT-
 *   APPROVAL`), and settlement data does not exist in sandbox at all, so this is written
 *   to the shape the normaliser produces and exercised with a constructed settlement, not
 *   a live one. Crucially, the ledger movement is posted ONLY per disclosed member
 *   transaction, using the settlement's own provider-reported figures. A settlement with
 *   no disclosed membership is STORED — so it is not lost — but nothing is posted, because
 *   posting an aggregate movement we cannot attribute would be assuming a structure we
 *   have not confirmed. That is the line the brief draws, and this respects it.
 *
 *   Recording a settlement never changes a merchant's balance: what we owe the merchant
 *   was accrued at collection. Settlement moves our own asset and reveals the provider's
 *   fee — it is our books, not theirs.
 */
import { and, eq } from "drizzle-orm";
import type { CollectDatabase } from "../db/client.js";
import type { DataEnvironment } from "../config/env.js";
import { type CurrencyCode, fromMinor } from "../money/index.js";
import { newPublicId } from "../db/ids.js";
import * as schema from "../db/schema/index.js";
import { postSettlementForTransaction } from "./ledger.js";

/** A member of a settlement, as disclosed by the provider. */
export interface SettlementMember {
  readonly providerTransactionId: string;
  readonly grossAmountMinor: number;
  readonly feeAmountMinor: number;
  readonly netAmountMinor: number;
}

export interface SettlementInput {
  readonly environment: DataEnvironment;
  readonly provider: string;
  readonly providerSettlementId: string;
  readonly currency: CurrencyCode;
  readonly grossAmountMinor: number;
  readonly netAmountMinor: number;
  readonly feeAmountMinor: number;
  readonly providerStatus: string;
  readonly status: "awaiting_settlement" | "settling" | "settled" | "flagged";
  readonly destination: "wallet" | "bank_account" | null;
  readonly members: readonly SettlementMember[];
  readonly raw: unknown;
  readonly now?: Date;
}

export interface RecordSettlementResult {
  readonly publicId: string;
  readonly posted: number;
  readonly membershipDisclosed: boolean;
}

/**
 * Store a settlement and, where membership is disclosed, reconcile its members.
 *
 * A SERVICE operation — a settlement may cover many merchants, so it is not tenant-scoped.
 * Idempotent on `(provider, environment, providerSettlementId)`: re-recording the same
 * settlement returns the existing one and posts nothing new.
 */
export async function recordSettlement(
  db: CollectDatabase,
  input: SettlementInput,
): Promise<RecordSettlementResult> {
  const now = input.now ?? new Date();

  return db.withService(async ({ tx }) => {
    const existing = await tx
      .select({ id: schema.settlements.id, publicId: schema.settlements.publicId })
      .from(schema.settlements)
      .where(
        and(
          eq(schema.settlements.provider, input.provider),
          eq(schema.settlements.environment, input.environment),
          eq(schema.settlements.providerSettlementId, input.providerSettlementId),
        ),
      )
      .limit(1);

    // Already recorded. Do not re-post; a settlement is ingested once.
    if (existing[0]) {
      return { publicId: existing[0].publicId, posted: 0, membershipDisclosed: input.members.length > 0 };
    }

    const publicId = newPublicId("settlement");
    const inserted = await tx
      .insert(schema.settlements)
      .values({
        publicId,
        environment: input.environment,
        provider: input.provider,
        providerSettlementId: input.providerSettlementId,
        currency: input.currency,
        grossAmountMinor: input.grossAmountMinor,
        netAmountMinor: input.netAmountMinor,
        feeAmountMinor: input.feeAmountMinor,
        providerStatus: input.providerStatus,
        status: input.status,
        destination: input.destination,
        chargeCount: input.members.length > 0 ? input.members.length : null,
        fees: { total: input.feeAmountMinor },
        settledAt: input.status === "settled" ? now : null,
        raw: input.raw ?? {},
      })
      .returning({ id: schema.settlements.id });
    const settlementId = inserted[0]!.id;

    if (input.members.length === 0) {
      /*
       * No membership disclosed. The settlement is recorded so a bank reconciliation can
       * still use it, but nothing is posted or marked per transaction — attributing an
       * aggregate to individual merchants without the provider telling us how would be
       * assuming settlement structure we have not confirmed.
       */
      return { publicId, posted: 0, membershipDisclosed: false };
    }

    let posted = 0;
    for (const member of input.members) {
      // Resolve the local transaction the provider named.
      const local = await tx
        .select({
          id: schema.transactions.id,
          businessId: schema.transactions.businessId,
          currency: schema.transactions.currency,
        })
        .from(schema.transactions)
        .where(
          and(
            eq(schema.transactions.environment, input.environment),
            eq(schema.transactions.providerTransactionId, member.providerTransactionId),
          ),
        )
        .limit(1);
      const txn = local[0];
      if (!txn) {
        /*
         * The settlement names a transaction we do not hold. A `settlement_items` row
         * requires a business, and there is none to name, so nothing is recorded here —
         * the same money shows up as a `missing_locally` finding when reconciliation runs
         * over the window, which is the right place for "the provider has money we have no
         * record of".
         */
        continue;
      }

      const currency = txn.currency as CurrencyCode;
      await tx
        .insert(schema.settlementItems)
        .values({
          settlementId,
          businessId: txn.businessId,
          environment: input.environment,
          transactionId: txn.id,
          providerTransactionId: member.providerTransactionId,
          grossAmountMinor: member.grossAmountMinor,
          feeAmountMinor: member.feeAmountMinor,
          netAmountMinor: member.netAmountMinor,
          currency,
        })
        .onConflictDoNothing();

      // Mark the transaction settled and post the asset movement, in this transaction.
      await tx
        .update(schema.transactions)
        .set({
          settlementStatus: "settled",
          settlementId,
          settledAmountMinor: member.netAmountMinor,
          settledAt: now,
          updatedAt: now,
        })
        .where(eq(schema.transactions.id, txn.id));

      await postSettlementForTransaction(tx, {
        businessId: txn.businessId,
        environment: input.environment,
        transactionId: txn.id,
        settlementId,
        provider: input.provider,
        netSettled: fromMinor(member.netAmountMinor, currency),
        providerFee: fromMinor(member.feeAmountMinor, currency),
      });
      posted += 1;
    }

    return { publicId, posted, membershipDisclosed: true };
  });
}

import { and, eq, isNotNull, isNull, like, or, sql } from "drizzle-orm";
import { cardTransactions } from "@workspace/db";

export interface FundingProviderIdentity {
  providerName: string;
  providerTransactionId: string | null;
  providerReference: string | null;
}

export function fundingProviderIdentity(input: {
  providerName: string;
  providerTransactionId?: string | null;
  providerReference?: string | null;
}): FundingProviderIdentity {
  const providerName = input.providerName.trim().toLowerCase();
  if (!providerName) throw new Error("Card funding provider identity requires a provider name");

  const exact = (value: string | null | undefined): string | null => {
    const trimmed = value?.trim();
    return trimmed ? trimmed : null;
  };

  return {
    providerName,
    providerTransactionId: exact(input.providerTransactionId),
    providerReference: exact(input.providerReference),
  };
}

type FundingTransactionInsert = typeof cardTransactions.$inferInsert;

type FundingTransactionValues = Omit<
  FundingTransactionInsert,
  | "providerName"
  | "providerTransactionId"
  | "providerReference"
  | "providerEventType"
  | "fundingSettledAt"
  | "fundingBalanceAppliedAt"
  | "fundingBalanceReversedAt"
>;

export interface FundingObservation {
  id: number;
  inserted: boolean;
  balanceApplicationClaimed: boolean;
  reversalApplicationClaimed: boolean;
  reversalAmount: string | null;
  legacyRouteMatch: boolean;
}

const terminalFailureStatuses = new Set(["DECLINED", "FAILED", "REVERSED"]);

export const isTerminalFundingStatus = (status: string): boolean =>
  terminalFailureStatuses.has(status.toUpperCase());

interface FundingReversalClaim {
  claimed: boolean;
  amount: string | null;
}

export async function claimFundingBalanceReversal(
  dtx: any,
  transactionId: number,
  claimedAt: Date,
): Promise<FundingReversalClaim> {
  const [claimed] = await dtx
    .update(cardTransactions)
    .set({ fundingBalanceReversedAt: claimedAt })
    .where(
      and(
        eq(cardTransactions.id, transactionId),
        eq(cardTransactions.status, "REVERSED"),
        isNotNull(cardTransactions.fundingBalanceAppliedAt),
        isNull(cardTransactions.fundingBalanceReversedAt),
      ),
    )
    .returning({ amount: cardTransactions.amount });

  return {
    claimed: Boolean(claimed),
    amount: claimed?.amount == null ? null : String(claimed.amount),
  };
}

export async function observeFundingTransaction(
  dtx: any,
  identity: FundingProviderIdentity,
  values: FundingTransactionValues,
): Promise<FundingObservation> {
  const observedStatus = String(values.status ?? "SUCCESS").toUpperCase();
  const identified = Boolean(identity.providerTransactionId);
  const persistedStatus = identified ? observedStatus : "PENDING";
  const observedAt = new Date();
  const insertValues: FundingTransactionInsert = {
    ...values,
    status: persistedStatus,
    providerName: identity.providerName,
    providerTransactionId: identity.providerTransactionId,
    providerReference: identity.providerReference,
    providerEventType: "FUNDING",
    fundingSettledAt: identified && observedStatus === "SUCCESS" ? observedAt : null,
    fundingBalanceAppliedAt: null,
    fundingBalanceReversedAt: null,
  };

  let insertedRow: { id: number } | undefined;
  if (identity.providerTransactionId) {
    [insertedRow] = await dtx
      .insert(cardTransactions)
      .values(insertValues)
      .onConflictDoNothing()
      .returning({ id: cardTransactions.id });
  } else {
    [insertedRow] = await dtx
      .insert(cardTransactions)
      .values(insertValues)
      .returning({ id: cardTransactions.id });
  }

  let id = insertedRow?.id;
  let legacyRouteMatch = false;

  if (!id && identity.providerTransactionId) {
    const [existing] = await dtx
      .select({
        id: cardTransactions.id,
        legacyRouteMatch: sql<boolean>`
          ${cardTransactions.providerTransactionId} IS NULL
          AND ${cardTransactions.providerName} IS NULL
          AND ${cardTransactions.providerEventType} IS NULL
          AND (
            ${cardTransactions.sourceAmountNgn} IS NOT NULL
            OR ${cardTransactions.description} LIKE 'Refund of tx #% to card:%'
          )
        `,
      })
      .from(cardTransactions)
      .where(
        and(
          eq(cardTransactions.cardId, values.cardId),
          or(
            and(
              eq(cardTransactions.providerEventType, "FUNDING"),
              eq(cardTransactions.providerName, identity.providerName),
              eq(cardTransactions.providerTransactionId, identity.providerTransactionId),
            ),
            and(
              isNull(cardTransactions.providerTransactionId),
              isNull(cardTransactions.providerName),
              isNull(cardTransactions.providerEventType),
              eq(cardTransactions.providerRef, identity.providerTransactionId),
              or(
                isNotNull(cardTransactions.sourceAmountNgn),
                like(cardTransactions.description, "Refund of tx #% to card:%"),
              ),
              eq(cardTransactions.type, "CREDIT"),
            ),
          ),
        ),
      )
      .limit(1);

    if (!existing) {
      throw new Error("Funding transaction-id conflicted but its card transaction could not be found");
    }
    id = existing.id;
    legacyRouteMatch = Boolean(existing.legacyRouteMatch);
  }

  if (!id) throw new Error("Funding observation was not persisted");

  const incomingIsFailure = identified && isTerminalFundingStatus(observedStatus);
  await dtx
    .update(cardTransactions)
    .set({
      providerName: sql`COALESCE(${cardTransactions.providerName}, ${identity.providerName})`,
      providerTransactionId: identity.providerTransactionId
        ? sql`COALESCE(${cardTransactions.providerTransactionId}, ${identity.providerTransactionId})`
        : cardTransactions.providerTransactionId,
      providerReference: identity.providerReference
        ? sql`COALESCE(${cardTransactions.providerReference}, ${identity.providerReference})`
        : cardTransactions.providerReference,
      providerEventType: sql`COALESCE(${cardTransactions.providerEventType}, 'FUNDING')`,
      providerRef: values.providerRef
        ? sql`COALESCE(${cardTransactions.providerRef}, ${values.providerRef})`
        : cardTransactions.providerRef,
      providerCategory:
        values.providerCategory && String(values.providerCategory).toUpperCase() === "CARD_REFUND"
          ? sql`'CARD_REFUND'`
          : values.providerCategory
            ? sql`COALESCE(${cardTransactions.providerCategory}, ${values.providerCategory})`
            : cardTransactions.providerCategory,
      status: incomingIsFailure
        ? persistedStatus
        : persistedStatus === "SUCCESS"
          ? sql`CASE WHEN ${cardTransactions.status} IN ('DECLINED', 'FAILED', 'REVERSED') THEN ${cardTransactions.status} ELSE 'SUCCESS' END`
          : sql`CASE WHEN ${cardTransactions.status} IN ('SUCCESS', 'DECLINED', 'FAILED', 'REVERSED') THEN ${cardTransactions.status} ELSE ${persistedStatus} END`,
      fundingSettledAt:
        identified && observedStatus === "SUCCESS"
          ? sql`CASE WHEN ${cardTransactions.status} IN ('DECLINED', 'FAILED', 'REVERSED') THEN ${cardTransactions.fundingSettledAt} ELSE COALESCE(${cardTransactions.fundingSettledAt}, ${observedAt}) END`
          : cardTransactions.fundingSettledAt,
      sourceAmountNgn:
        values.sourceAmountNgn != null
          ? sql`COALESCE(${cardTransactions.sourceAmountNgn}, ${values.sourceAmountNgn})`
          : cardTransactions.sourceAmountNgn,
      fxRate:
        values.fxRate != null
          ? sql`COALESCE(${cardTransactions.fxRate}, ${values.fxRate})`
          : cardTransactions.fxRate,
      fxBaseRate:
        values.fxBaseRate != null
          ? sql`COALESCE(${cardTransactions.fxBaseRate}, ${values.fxBaseRate})`
          : cardTransactions.fxBaseRate,
      fxMarkupRate:
        values.fxMarkupRate != null
          ? sql`COALESCE(${cardTransactions.fxMarkupRate}, ${values.fxMarkupRate})`
          : cardTransactions.fxMarkupRate,
      fxSpreadNgn:
        values.fxSpreadNgn != null
          ? sql`COALESCE(${cardTransactions.fxSpreadNgn}, ${values.fxSpreadNgn})`
          : cardTransactions.fxSpreadNgn,
      fundingBalanceAppliedAt: legacyRouteMatch
        ? sql`COALESCE(${cardTransactions.fundingBalanceAppliedAt}, ${cardTransactions.createdAt}, ${observedAt})`
        : cardTransactions.fundingBalanceAppliedAt,
    })
    .where(eq(cardTransactions.id, id));

  const mayClaim = identified && observedStatus === "SUCCESS" && !incomingIsFailure;

  let balanceApplicationClaimed = false;
  if (mayClaim && !legacyRouteMatch) {
    const [claimed] = await dtx
      .update(cardTransactions)
      .set({ fundingBalanceAppliedAt: observedAt })
      .where(
        and(
          eq(cardTransactions.id, id),
          eq(cardTransactions.status, "SUCCESS"),
          isNull(cardTransactions.fundingBalanceAppliedAt),
        ),
      )
      .returning({ id: cardTransactions.id });
    balanceApplicationClaimed = Boolean(claimed);
  }

  const reversalClaim =
    identified && observedStatus === "REVERSED"
      ? await claimFundingBalanceReversal(dtx, id, observedAt)
      : { claimed: false, amount: null };

  return {
    id,
    inserted: Boolean(insertedRow),
    balanceApplicationClaimed,
    reversalApplicationClaimed: reversalClaim.claimed,
    reversalAmount: reversalClaim.amount,
    legacyRouteMatch,
  };
}

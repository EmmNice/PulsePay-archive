import { and, asc, eq, inArray, sql } from "drizzle-orm";
import {
  cardObligationRecoveries,
  cardObligations,
  transactions,
  wallets,
} from "@workspace/db";
import { db } from "../db";
import { runningBalance } from "../money";

export type ObligationSource = "WITHDRAWAL_REVERSAL";

export type RecoverySource = "NGN_WALLET";

export const OBLIGATION_RECOVERY_TYPE = "card_reversal_recovery";

export interface RaiseObligationInput {
  userId: string;
  source: ObligationSource;
  sourceRef: string;
  reason: string;
  amountNgn: number;
  amountUsd?: number | null;
  fxBaseRate?: number | null;
  cardId?: string | null;
  provider?: string | null;
  providerRef?: string | null;
}

export interface ObligationRecoveryResult {
  obligationId: number | null;
  raised: boolean;
  recoveredNgn: number;
  outstandingNgn: number;
  settled: boolean;
  drawnFrom: RecoverySource[];
}

export async function raiseAndRecoverObligation(
  input: RaiseObligationInput,
): Promise<ObligationRecoveryResult> {
  const amountNgn = round2(input.amountNgn);
  if (!(amountNgn > 0)) {
    return { obligationId: null, raised: false, recoveredNgn: 0, outstandingNgn: 0, settled: true, drawnFrom: [] };
  }

  const claimed = await db
    .insert(cardObligations)
    .values({
      userId: input.userId,
      source: input.source,
      sourceRef: input.sourceRef,
      cardId: input.cardId ?? null,
      provider: input.provider ?? null,
      providerRef: input.providerRef ?? null,
      reason: input.reason.slice(0, 500),
      amountUsd:
        input.amountUsd === null || input.amountUsd === undefined ? null : String(input.amountUsd),
      amountNgn: amountNgn.toFixed(2),
      fxBaseRate:
        input.fxBaseRate === null || input.fxBaseRate === undefined
          ? null
          : String(input.fxBaseRate),
      outstandingNgn: amountNgn.toFixed(2),
      status: "OUTSTANDING",
    })
    .onConflictDoNothing({ target: [cardObligations.source, cardObligations.sourceRef] })
    .returning({ id: cardObligations.id });

  if (claimed.length === 0) {
    const [existing] = await db
      .select()
      .from(cardObligations)
      .where(
        and(eq(cardObligations.source, input.source), eq(cardObligations.sourceRef, input.sourceRef)),
      );
    const outstanding = parseFloat(String(existing?.outstandingNgn ?? "0")) || 0;
    return {
      obligationId: existing?.id ?? null,
      raised: false,
      recoveredNgn: 0,
      outstandingNgn: outstanding,
      settled: outstanding === 0,
      drawnFrom: [],
    };
  }

  const obligationId = claimed[0].id;
  console.warn(
    `[CardObligation] raised #${obligationId} for ${input.userId}: ₦${amountNgn.toFixed(2)} ` +
      `(${input.source} ${input.sourceRef}) — ${input.reason}`,
  );

  const recovery = await recoverObligations(input.userId);
  const [row] = await db
    .select({ outstandingNgn: cardObligations.outstandingNgn })
    .from(cardObligations)
    .where(eq(cardObligations.id, obligationId));
  const outstanding = parseFloat(String(row?.outstandingNgn ?? "0")) || 0;

  return {
    obligationId,
    raised: true,
    recoveredNgn: recovery.recoveredNgn,
    outstandingNgn: outstanding,
    settled: outstanding === 0,
    drawnFrom: recovery.drawnFrom,
  };
}

export async function recoverObligations(userId: string): Promise<{
  recoveredNgn: number;
  outstandingNgn: number;
  settledIds: number[];
  drawnFrom: RecoverySource[];
}> {
  const empty = { recoveredNgn: 0, outstandingNgn: 0, settledIds: [], drawnFrom: [] as RecoverySource[] };
  try {
    const owed = await db
      .select()
      .from(cardObligations)
      .where(and(eq(cardObligations.userId, userId), eq(cardObligations.status, "OUTSTANDING")))
      .orderBy(asc(cardObligations.createdAt));
    if (owed.length === 0) return empty;

    let recovered = 0;
    const settledIds: number[] = [];
    const drawnFrom = new Set<RecoverySource>();

    for (const obligation of owed) {
      const outstanding = parseFloat(String(obligation.outstandingNgn));
      if (!(outstanding > 0)) {
        await markSettled(obligation.id);
        settledIds.push(obligation.id);
        continue;
      }

      let remaining = outstanding;
      const fromNgn = await recoverFromNgn({ obligation, maxNgn: remaining });
      if (fromNgn > 0) {
        remaining = round2(remaining - fromNgn);
        recovered += fromNgn;
        drawnFrom.add("NGN_WALLET");
      }

      if (remaining <= 0) settledIds.push(obligation.id);
    }

    const outstandingTotal = await outstandingNgnFor(userId);
    if (recovered > 0) {
      console.log(
        `[CardObligation] recovered ₦${recovered.toFixed(2)} from ${userId} across ` +
          `${settledIds.length} settled debt(s); ₦${outstandingTotal.toFixed(2)} still owed`,
      );
    }
    return {
      recoveredNgn: round2(recovered),
      outstandingNgn: outstandingTotal,
      settledIds,
      drawnFrom: [...drawnFrom],
    };
  } catch (err) {
    console.error(
      `[CardObligation] recovery failed for ${userId}: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
    return empty;
  }
}

async function recoverFromNgn(args: {
  obligation: typeof cardObligations.$inferSelect;
  maxNgn: number;
}): Promise<number> {
  const [wallet] = await db
    .select({ id: wallets.id, balance: wallets.balance })
    .from(wallets)
    .where(eq(wallets.userId, args.obligation.userId));
  if (!wallet) return 0;

  const available = parseFloat(String(wallet.balance)) || 0;
  const take = round2(Math.min(args.maxNgn, available));
  if (!(take > 0)) return 0;

  return applyRecovery({
    obligation: args.obligation,
    source: "NGN_WALLET",
    walletId: wallet.id,
    amountNgn: take,
  });
}

async function applyRecovery(args: {
  obligation: typeof cardObligations.$inferSelect;
  source: RecoverySource;
  walletId: number;
  amountNgn: number;
}): Promise<number> {
  const { obligation, amountNgn } = args;
  try {
    return await db.transaction(async (tx) => {
      const [claimed] = await tx
        .update(cardObligations)
        .set({
          recoveredNgn: sql`${cardObligations.recoveredNgn} + ${amountNgn.toFixed(2)}::numeric`,
          outstandingNgn: sql`${cardObligations.outstandingNgn} - ${amountNgn.toFixed(2)}::numeric`,
          updatedAt: new Date(),
        })
        .where(
          sql`${cardObligations.id} = ${obligation.id}
              AND ${cardObligations.status} = 'OUTSTANDING'
              AND ${cardObligations.outstandingNgn} >= ${amountNgn.toFixed(2)}::numeric`,
        )
        .returning();
      if (!claimed) return 0;

      const [debited] = await tx
        .update(wallets)
        .set({ balance: sql`${wallets.balance} - ${amountNgn.toFixed(2)}::numeric` })
        .where(
          sql`${wallets.id} = ${args.walletId} AND ${wallets.balance} >= ${amountNgn.toFixed(2)}::numeric`,
        )
        .returning();
      if (!debited) {
        throw new ObligationInsufficientFunds();
      }

      const note =
        `Recovery of reversed card withdrawal — ${obligation.reason}`.slice(0, 240) +
        ` [obligation #${obligation.id}]`;
      const [ledgerRow] = await tx
        .insert(transactions)
        .values({
          fromWalletId: args.walletId,
          toWalletId: null,
          amount: amountNgn.toFixed(2),
          type: OBLIGATION_RECOVERY_TYPE,
          status: "completed",
          note,
          gatewayTransactionReference: obligation.providerRef ?? null,
          ...runningBalance(debited.balance, amountNgn.toFixed(2), "DEBIT"),
        })
        .returning({ id: transactions.id });

      await tx.insert(cardObligationRecoveries).values({
        obligationId: obligation.id,
        userId: obligation.userId,
        source: args.source,
        amountNgn: amountNgn.toFixed(2),
        transactionId: ledgerRow?.id ?? null,
      });

      const remaining = parseFloat(String(claimed.outstandingNgn));
      if (remaining <= 0.004) {
        await tx
          .update(cardObligations)
          .set({ status: "SETTLED", settledAt: new Date(), outstandingNgn: "0.00" })
          .where(eq(cardObligations.id, obligation.id));
        console.log(`[CardObligation] #${obligation.id} settled in full`);
      }

      return amountNgn;
    });
  } catch (err) {
    if (err instanceof ObligationInsufficientFunds) return 0;
    console.error(
      `[CardObligation] could not recover ₦${amountNgn} for #${obligation.id}: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
    return 0;
  }
}

class ObligationInsufficientFunds extends Error {
  constructor() {
    super("insufficient funds for obligation recovery");
    this.name = "ObligationInsufficientFunds";
  }
}

async function markSettled(obligationId: number): Promise<void> {
  await db
    .update(cardObligations)
    .set({ status: "SETTLED", settledAt: new Date(), outstandingNgn: "0.00" })
    .where(and(eq(cardObligations.id, obligationId), eq(cardObligations.status, "OUTSTANDING")));
}

export async function outstandingNgnFor(userId: string): Promise<number> {
  const rows = await db
    .select({ total: sql<string>`COALESCE(SUM(${cardObligations.outstandingNgn}), 0)` })
    .from(cardObligations)
    .where(and(eq(cardObligations.userId, userId), eq(cardObligations.status, "OUTSTANDING")));
  return round2(parseFloat(rows[0]?.total ?? "0") || 0);
}

export async function outstandingObligationsFor(userId: string) {
  return db
    .select()
    .from(cardObligations)
    .where(and(eq(cardObligations.userId, userId), eq(cardObligations.status, "OUTSTANDING")))
    .orderBy(asc(cardObligations.createdAt));
}

export async function recoveriesFor(obligationId: number) {
  return db
    .select()
    .from(cardObligationRecoveries)
    .where(eq(cardObligationRecoveries.obligationId, obligationId))
    .orderBy(asc(cardObligationRecoveries.createdAt));
}

export async function recoveryRestrictionFor(userId: string): Promise<{
  restricted: boolean;
  outstandingNgn: number;
}> {
  try {
    const outstanding = await outstandingNgnFor(userId);
    return { restricted: outstanding > 0, outstandingNgn: outstanding };
  } catch (err) {
    console.error(
      `[CardObligation] restriction check failed for ${userId} (failing open): ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
    return { restricted: false, outstandingNgn: 0 };
  }
}

export const RECOVERY_EXEMPT_DEBIT_TYPES: readonly string[] = [
  OBLIGATION_RECOVERY_TYPE,
  "card_fee_recovery",
  "card_failed_txn_fee",
  "card_maintenance_fee",
  "card_issuance_fee",
  "kyc_lookup_fee",
];

export class RecoveryRestrictedError extends Error {
  readonly code = "RECOVERY_RESTRICTED";
  readonly outstandingNgn: number;
  constructor(outstandingNgn: number) {
    super(
      `This action is unavailable while ₦${outstandingNgn.toLocaleString("en-NG", { minimumFractionDigits: 2 })} ` +
        `is being recovered from a reversed card withdrawal. Add funds and it will be settled automatically.`,
    );
    this.name = "RecoveryRestrictedError";
    this.outstandingNgn = outstandingNgn;
  }
}

export async function assertNotUnderRecoveryRestriction(
  exec: {
    select: (...args: any[]) => any;
  },
  args: { walletId: number; type: string },
): Promise<void> {
  if (RECOVERY_EXEMPT_DEBIT_TYPES.includes(args.type)) return;
  try {
    const rows = await exec
      .select({ total: sql<string>`COALESCE(SUM(${cardObligations.outstandingNgn}), 0)` })
      .from(cardObligations)
      .innerJoin(wallets, eq(wallets.userId, cardObligations.userId))
      .where(and(eq(wallets.id, args.walletId), eq(cardObligations.status, "OUTSTANDING")));
    const outstanding = round2(parseFloat(rows[0]?.total ?? "0") || 0);
    if (outstanding > 0) throw new RecoveryRestrictedError(outstanding);
  } catch (err) {
    if (err instanceof RecoveryRestrictedError) throw err;
    console.error(
      `[CardObligation] binding restriction check failed for wallet ${args.walletId} ` +
        `(failing open): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export function enforceRecoveryRestriction(getUserId: (req: any) => string | undefined) {
  return async (req: any, res: any, next: any): Promise<void> => {
    const userId = getUserId(req);
    if (!userId) return next();
    const { restricted, outstandingNgn } = await recoveryRestrictionFor(userId);
    if (!restricted) return next();
    res.status(403).json({
      code: "RECOVERY_RESTRICTED",
      message:
        `A reversed card withdrawal of ₦${outstandingNgn.toLocaleString("en-NG", { minimumFractionDigits: 2 })} ` +
        `is being recovered from your account. Outgoing payments are paused until it settles. ` +
        `Add funds and it settles automatically.`,
      outstandingNgn,
      resolution: "ADD_FUNDS",
    });
  };
}

export async function writeOffObligation(args: {
  obligationId: number;
  adminId: string;
  reason: string;
}): Promise<boolean> {
  const [updated] = await db
    .update(cardObligations)
    .set({
      status: "WRITTEN_OFF",
      writtenOffBy: args.adminId,
      reason: sql`${cardObligations.reason} || ' | written off: ' || ${args.reason}`,
      outstandingNgn: "0.00",
      settledAt: new Date(),
      updatedAt: new Date(),
    })
    .where(
      and(eq(cardObligations.id, args.obligationId), eq(cardObligations.status, "OUTSTANDING")),
    )
    .returning({ id: cardObligations.id });
  if (updated) {
    console.warn(
      `[CardObligation] #${args.obligationId} WRITTEN OFF by ${args.adminId}: ${args.reason}`,
    );
  }
  return Boolean(updated);
}

export async function allOutstandingObligations(limit = 200) {
  return db
    .select()
    .from(cardObligations)
    .where(inArray(cardObligations.status, ["OUTSTANDING"]))
    .orderBy(asc(cardObligations.createdAt))
    .limit(limit);
}

function round2(n: number): number {
  return parseFloat(n.toFixed(2));
}

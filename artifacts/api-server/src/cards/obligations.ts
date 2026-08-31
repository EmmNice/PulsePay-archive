/**
 * Recoverable customer debts, and the restriction that applies while one is outstanding.
 *
 * ```
 *   provider reverses a confirmed withdrawal
 *     → record the reversal in the ledger
 *     → raise an explicit obligation for what was credited
 *     → recover: USD balance first, then NGN at the locked rate
 *     → whatever cannot be recovered stays outstanding and visible
 *     → outbound money movement is restricted until it is settled
 * ```
 *
 * ## The rule this module exists to keep
 *
 * A reversal must neither create money nor be ignored. When a provider takes back a
 * withdrawal it already confirmed, the naira has been in the customer's wallet for hours
 * or days and may be gone. The three easy answers are all wrong:
 *
 *   · forcing the wallet negative invents an overdraft product nobody designed;
 *   · writing the loss off silently creates money;
 *   · not recording the reversal leaves our ledger disagreeing with the provider's.
 *
 * So the debt is a row. It is recovered in full if the funds are there, partially if only
 * some are, and the remainder stays recoverable against future credits. Nothing is ever
 * manufactured, and every debit carries its reason.
 *
 * ## Recovery order, and the honest caveat
 *
 * The specified order is **USD balance first, then NGN**, because a reversed USD withdrawal
 * is a USD event. That order is implemented here. But see `usdRecoverySource`: PulsePay has
 * no per-user USD wallet today — `wallets.user_id` is UNIQUE, so a customer has exactly one
 * wallet and it is NGN — and the withdrawal flow credits the main NGN wallet after
 * conversion. So in practice the USD step finds nothing and recovery happens in naira,
 * which is where the money actually went. The ordering is real and will start doing work
 * the day a USD wallet exists; it is not a comment pretending to be code.
 *
 * ## Why the ORIGINAL rate, not today's
 *
 * Recovery converts at the rate stored on the withdrawal, not the current admin rate. Both
 * are "PulsePay's approved rate" — the stored one is a snapshot of exactly that config — but
 * only the stored one returns the customer to where they were. Clawing back at a moved rate
 * would turn a provider's mistake into an FX trade against a customer who did nothing wrong,
 * which is the same reasoning `cards/reversal.ts` already applies to admin reversals.
 */

import { and, asc, eq, inArray, sql } from "drizzle-orm";
import {
  cardObligationRecoveries,
  cardObligations,
  transactions,
  wallets,
} from "@workspace/db";
import { db } from "../db";
import { runningBalance } from "../money";

/** Where a debt came from. Named, so a ledger line can always explain itself. */
export type ObligationSource = "WITHDRAWAL_REVERSAL";

/** The ledger type every obligation recovery debit is written as. */
export const OBLIGATION_RECOVERY_TYPE = "card_reversal_recovery";

export interface RaiseObligationInput {
  userId: string;
  source: ObligationSource;
  /** The row this debt came from — `card_withdrawals.id` for a reversal. */
  sourceRef: string;
  reason: string;
  /** Naira actually credited to the customer. The authoritative debt. */
  amountNgn: number;
  /** The reversed amount in the card's currency, for provider reconciliation. */
  amountUsd?: number | null;
  /** The rate the original credit used. Recovery honours it. */
  fxBaseRate?: number | null;
  cardId?: string | null;
  provider?: string | null;
  providerRef?: string | null;
}

export interface ObligationRecoveryResult {
  obligationId: number | null;
  /** False when this source event had already raised an obligation. */
  raised: boolean;
  recoveredNgn: number;
  outstandingNgn: number;
  /** True when the debt is fully settled and no restriction remains from it. */
  settled: boolean;
  /** Which balances the recovery drew on, in order. */
  drawnFrom: Array<"USD_WALLET" | "NGN_WALLET">;
}

/**
 * Raise a debt for a reversed withdrawal and immediately try to recover it.
 *
 * Idempotent on `(source, sourceRef)`: a redelivered reversal cannot raise a second
 * obligation for one withdrawal, which is what "posted to the ledger exactly once" means
 * here. A duplicate returns the current state without moving money.
 *
 * Recovery is attempted inline so the common case — the customer still has the funds —
 * behaves like an immediate clawback and leaves no restriction behind.
 */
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
    // Already raised. Report where it stands without re-applying anything.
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

/**
 * Recover everything this user owes, as far as their balances allow.
 *
 * Oldest debt first, and within each debt the USD balance before the NGN one. Safe to call
 * after any wallet credit and never throws: it runs in the aftermath of money arriving, and
 * a recovery problem must not turn a completed top-up into an error the customer sees.
 */
export async function recoverObligations(userId: string): Promise<{
  recoveredNgn: number;
  outstandingNgn: number;
  settledIds: number[];
  drawnFrom: Array<"USD_WALLET" | "NGN_WALLET">;
}> {
  const empty = { recoveredNgn: 0, outstandingNgn: 0, settledIds: [], drawnFrom: [] as Array<"USD_WALLET" | "NGN_WALLET"> };
  try {
    const owed = await db
      .select()
      .from(cardObligations)
      .where(and(eq(cardObligations.userId, userId), eq(cardObligations.status, "OUTSTANDING")))
      .orderBy(asc(cardObligations.createdAt));
    if (owed.length === 0) return empty;

    let recovered = 0;
    const settledIds: number[] = [];
    const drawnFrom = new Set<"USD_WALLET" | "NGN_WALLET">();

    for (const obligation of owed) {
      const outstanding = parseFloat(String(obligation.outstandingNgn));
      if (!(outstanding > 0)) {
        await markSettled(obligation.id);
        settledIds.push(obligation.id);
        continue;
      }

      /*
       * USD first, because a reversed USD withdrawal is a USD debt and the specified
       * order is USD then NGN. `usdRecoverySource` returns null today — see its docblock
       * — so this contributes nothing until a USD wallet exists, at which point it starts
       * working without a change here.
       */
      let remaining = outstanding;
      const fromUsd = await recoverFromUsd({ obligation, maxNgn: remaining });
      if (fromUsd > 0) {
        remaining = round2(remaining - fromUsd);
        recovered += fromUsd;
        drawnFrom.add("USD_WALLET");
      }

      if (remaining > 0) {
        const fromNgn = await recoverFromNgn({ obligation, maxNgn: remaining });
        if (fromNgn > 0) {
          remaining = round2(remaining - fromNgn);
          recovered += fromNgn;
          drawnFrom.add("NGN_WALLET");
        }
      }

      if (remaining <= 0) settledIds.push(obligation.id);
      /*
       * No `break` on a partial recovery.
       *
       * `feeRecovery` stops at the first row it cannot cover because its rows are uniform
       * fees. Debts here are arbitrary amounts, so a wallet that cannot cover an older
       * large debt may well cover a newer small one — and recovering what is possible is
       * the instruction. Each iteration is independently atomic, so continuing is safe.
       */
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

/**
 * The customer's USD balance available for recovery, or null when there is none.
 *
 * ## Why this returns null today
 *
 * PulsePay has no per-user USD wallet. `wallets.user_id` carries a UNIQUE constraint, so a
 * customer has exactly one wallet row, and every writer creates it as NGN. The USD
 * balances that DO exist belong to individual cards (`virtual_cards.balance`), and a card
 * balance is deliberately NOT used here: a reversal has just returned the withdrawn value
 * TO the card, so taking it straight back off the card would undo the reversal we were
 * told to honour and leave the provider and PulsePay disagreeing about the card again.
 *
 * So the USD step is a real step with nothing to draw on yet. It is kept because the
 * specified recovery order is USD-then-NGN, and the day a USD wallet exists this is the one
 * function that has to change.
 */
async function usdRecoverySource(_userId: string): Promise<{ walletId: number; balanceUsd: number } | null> {
  return null;
}

/** Draw down the USD balance, converting at the obligation's locked rate. */
async function recoverFromUsd(args: {
  obligation: typeof cardObligations.$inferSelect;
  maxNgn: number;
}): Promise<number> {
  const source = await usdRecoverySource(args.obligation.userId);
  if (!source) return 0;

  const rate = parseFloat(String(args.obligation.fxBaseRate ?? "0"));
  if (!(rate > 0)) {
    // Without the original rate there is no defensible conversion, and guessing one would
    // be an FX trade against the customer. Leave it to the NGN path.
    console.error(
      `[CardObligation] #${args.obligation.id} has no stored rate — skipping USD recovery`,
    );
    return 0;
  }

  const wantUsd = round4(args.maxNgn / rate);
  const takeUsd = Math.min(wantUsd, source.balanceUsd);
  if (!(takeUsd > 0)) return 0;
  const takeNgn = round2(takeUsd * rate);

  return applyRecovery({
    obligation: args.obligation,
    source: "USD_WALLET",
    walletId: source.walletId,
    amountNgn: takeNgn,
    amountUsd: takeUsd,
    fxRate: rate,
  });
}

/** Draw down the naira wallet. */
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
    amountUsd: null,
    fxRate: null,
  });
}

/**
 * Take one instalment, atomically, with its full audit trail.
 *
 * Four things happen or none of them do: the wallet is debited under a balance guard, a
 * wallet ledger row records the debit and why, the obligation's outstanding figure is
 * reduced under a guard of its own, and a recovery row links the two. A partial failure
 * here would be a debit nobody could explain, which is the specific outcome the
 * "never debit without recording why" rule forbids.
 *
 * Returns the naira actually taken — 0 when the wallet could not cover anything, which is
 * an ordinary outcome and not an error.
 */
async function applyRecovery(args: {
  obligation: typeof cardObligations.$inferSelect;
  source: "USD_WALLET" | "NGN_WALLET";
  walletId: number;
  amountNgn: number;
  amountUsd: number | null;
  fxRate: number | null;
}): Promise<number> {
  const { obligation, amountNgn } = args;
  try {
    return await db.transaction(async (tx) => {
      /*
       * Reduce the debt FIRST, guarded on it still being at least this large. That is the
       * claim: two concurrent credits both triggering recovery cannot take the same
       * instalment twice, because the second one's guard fails and it rolls back.
       */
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

      // The wallet debit, guarded so it can never overdraw.
      const [debited] = await tx
        .update(wallets)
        .set({ balance: sql`${wallets.balance} - ${amountNgn.toFixed(2)}::numeric` })
        .where(
          sql`${wallets.id} = ${args.walletId} AND ${wallets.balance} >= ${amountNgn.toFixed(2)}::numeric`,
        )
        .returning();
      if (!debited) {
        // The balance moved between the read and here. Roll the claim back by throwing —
        // the debt must not shrink without money moving.
        throw new ObligationInsufficientFunds();
      }

      /*
       * The wallet ledger row. Its own type and a note naming the obligation, so a
       * customer or an auditor reading the statement can see exactly why the debit
       * happened and trace it back. This is the "never debit without recording why" rule.
       */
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

      // And the obligation-side audit line, so one debt recovered in instalments has one
      // line per instalment rather than a running total that overwrites the last answer.
      await tx.insert(cardObligationRecoveries).values({
        obligationId: obligation.id,
        userId: obligation.userId,
        source: args.source,
        amountNgn: amountNgn.toFixed(2),
        amountUsd: args.amountUsd === null ? null : String(args.amountUsd),
        fxRate: args.fxRate === null ? null : String(args.fxRate),
        transactionId: ledgerRow?.id ?? null,
      });

      /*
       * Settled? Close it in the same transaction.
       *
       * `claimed` is the row AFTER the update, so `outstandingNgn` already has this
       * instalment deducted. Subtracting `amountNgn` again here marked any debt as settled
       * the moment one instalment covered half of it — silently forgiving the remainder,
       * which is precisely the "money created from nothing" this module exists to prevent.
       * Caught by the two-debt partial-recovery test.
       */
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

/** Signals "the balance could not cover this instalment", so the claim rolls back. */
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

// ── Reads, and the restriction ───────────────────────────────────────────────

/** Total naira this user still owes. 0 when nothing is outstanding. */
export async function outstandingNgnFor(userId: string): Promise<number> {
  const rows = await db
    .select({ total: sql<string>`COALESCE(SUM(${cardObligations.outstandingNgn}), 0)` })
    .from(cardObligations)
    .where(and(eq(cardObligations.userId, userId), eq(cardObligations.status, "OUTSTANDING")));
  return round2(parseFloat(rows[0]?.total ?? "0") || 0);
}

/** The outstanding debts themselves, for the customer's own view and the admin's. */
export async function outstandingObligationsFor(userId: string) {
  return db
    .select()
    .from(cardObligations)
    .where(and(eq(cardObligations.userId, userId), eq(cardObligations.status, "OUTSTANDING")))
    .orderBy(asc(cardObligations.createdAt));
}

/** Every instalment taken against one debt — the audit trail. */
export async function recoveriesFor(obligationId: number) {
  return db
    .select()
    .from(cardObligationRecoveries)
    .where(eq(cardObligationRecoveries.obligationId, obligationId))
    .orderBy(asc(cardObligationRecoveries.createdAt));
}

/**
 * Whether this user is under the financial-recovery restriction.
 *
 * Derived from outstanding debt rather than stored as a flag on the user, deliberately.
 * A stored flag is a second source of truth that can drift out of step with the ledger —
 * left set after a debt is settled (locking someone out of their own money over nothing) or
 * cleared while a debt remains. Deriving it means the restriction lifts the instant the
 * last naira is recovered, with no cleanup step that can fail.
 *
 * Fails OPEN. This gate exists to protect PulsePay's recovery position, not to protect the
 * customer's money, so a database blip must not strand a customer who owes nothing — the
 * KYC, compliance, PIN and fraud gates all still stand in front of every route this is
 * applied to.
 */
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

/**
 * Ledger types a restricted customer may still have debited.
 *
 * The restriction stops the customer moving money away from recovery. It must not stop
 * recovery itself, and it must not stop PulsePay collecting what it is owed — otherwise
 * the restriction would block the only thing that lifts it.
 */
export const RECOVERY_EXEMPT_DEBIT_TYPES: readonly string[] = [
  OBLIGATION_RECOVERY_TYPE,
  "card_fee_recovery",
  "card_failed_txn_fee",
  "card_maintenance_fee",
  "card_issuance_fee",
  "kyc_lookup_fee",
];

/**
 * Thrown by the binding guard. Carries the outstanding figure so the customer is told what
 * they owe rather than just being refused.
 */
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

/**
 * Refuse a debit that would move money away from an outstanding recovery.
 *
 * Called inside `storage.debitWallet`'s transaction, so it is binding rather than advisory.
 * Resolves the owner from the wallet — `wallets.user_id` is unique, so that is a 1:1 lookup
 * — because most debit callers do not pass a user id and a guard that only ran for the ones
 * that did would not be binding.
 *
 * Exempt types are PulsePay's own charges and the recovery debits themselves. Without that
 * exemption the restriction would block the recovery that lifts it, which is a deadlock
 * dressed as a safety feature.
 *
 * Fails OPEN on a query error, like the derived predicate: this protects PulsePay's
 * recovery position, not the customer's money, and every other gate on these paths still
 * stands.
 */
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

/**
 * Express middleware: refuse outbound money movement while a recovery is outstanding.
 *
 * The customer-facing half of the restriction. It exists alongside the binding guard in
 * `debitWallet` so the refusal arrives as a clear 403 naming the amount, before any work is
 * done — rather than as a generic error from deep inside a transaction. Several money-out
 * routes (both transfer paths, vault deposit) hand-roll their debits and never reach
 * `debitWallet` at all, so for those this middleware IS the enforcement.
 *
 * Deliberately narrow: it gates only what it is attached to. Logging in, reading history,
 * completing KYC, receiving money and adding funds are all untouched — the restriction is
 * about stopping value leaving, not about locking someone out of their own account.
 */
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
        `is being recovered from your account. Outgoing payments are paused until it is settled. ` +
        `Add funds and it will be settled automatically.`,
      outstandingNgn,
      // So a client can route the customer straight to the explanation rather than
      // leaving them to guess what they have done wrong.
      resolution: "ADD_FUNDS",
    });
  };
}

/** Admin write-off. Requires an actor and a reason; never happens automatically. */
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

/** Obligations an operator needs to see. */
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
function round4(n: number): number {
  return parseFloat(n.toFixed(4));
}

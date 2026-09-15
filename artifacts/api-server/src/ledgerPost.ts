/**
 * Posting a journal pair that has no customer wallet leg.
 * ═════════════════════════════════════════════════════════════════════════════
 *
 * The universal poster (`transactions_post_to_ledger`) is driven by `transactions` rows and is
 * structurally two-legged: one customer wallet account, one counterparty. That covers every
 * movement of a customer's money, and deliberately so — it means no money path can bypass the
 * journal.
 *
 * It cannot express a movement between two PLATFORM accounts, because there is no wallet leg and
 * no `transactions` row. Those movements are real and their absence is why several accounts in the
 * chart read zero forever:
 *
 *   · A payout SETTLING. The customer was debited when it was dispatched, which the trigger
 *     posted. What the trigger cannot see is the provider later taking that money out of our
 *     float — so `asset:payouts_in_flight` was encumbered at dispatch and never relieved, and grew
 *     without bound for the lifetime of the system.
 *   · Fee revenue on a transfer. The fee is folded into the same `transactions.amount` as the
 *     payout, so the whole gross posts against `asset:payouts_in_flight` and `income:fees` never
 *     received a naira of it. The split survives only on `bank_transfers.fee`.
 *
 * ## Why this is not a second implementation of the poster
 *
 * It is not a classifier. It takes explicit account codes and an explicit amount from a caller
 * that already knows both, and it does not decide anything — no type mapping, no side derivation,
 * no wallet attribution. Those rules stay in exactly one place. This is the primitive underneath
 * them, exposed for the platform-only case.
 *
 * ## Idempotency and failure
 *
 * `ledger_post_pair` is `ON CONFLICT (ref) DO NOTHING` on a deterministic ref, so a redelivery, a
 * retry, or two replicas settling the same transfer at once post exactly once — the same guarantee
 * the trigger relies on.
 *
 * Every function here returns a boolean and never throws. A journal posting must not be able to
 * fail an operation on real money: the settlement it records has already happened at the provider,
 * and refusing to mark a transfer completed because a bookkeeping row would not write would turn a
 * reporting gap into a stuck payout. A failure is logged and shows up as a reconciliation finding,
 * which is the correct place for it to surface.
 */
import { sql } from "drizzle-orm";

import { db } from "./db";
import { toKobo } from "./money";

/** Resolve-or-create a platform account id, then post one balanced pair. */
const POST_PAIR_SQL = (opts: {
  ref: string;
  kind: string;
  debitCode: string;
  creditCode: string;
  amountMinor: number;
  sourceTable: string;
  sourceId: string;
  metadata: Record<string, unknown>;
}) => sql`
  WITH dr AS (
    SELECT ledger_account_id(${opts.debitCode}, ${accountTypeOf(opts.debitCode)}, 'NGN', 'PLATFORM', NULL, true) AS id
  ), cr AS (
    SELECT ledger_account_id(${opts.creditCode}, ${accountTypeOf(opts.creditCode)}, 'NGN', 'PLATFORM', NULL, true) AS id
  )
  SELECT ledger_post_pair(
    ${opts.ref}, ${opts.kind}, now(), ${opts.sourceTable}, ${opts.sourceId},
    (SELECT id FROM dr), (SELECT id FROM cr),
    ${opts.amountMinor}::bigint, 'NGN', ${JSON.stringify(opts.metadata)}::jsonb
  ) AS posted
`;

/**
 * The account TYPE implied by a code's prefix.
 *
 * `ledger_account_id` needs a type for the case where it has to CREATE the account. Every account
 * used here is seeded by `ledgerSeedCommands`, so in practice the row already exists and the type
 * argument is ignored — but passing the wrong one would matter on a database where the seed had
 * not run, because `normal_side` is derived from it and that decides which way a balance moves.
 */
function accountTypeOf(code: string): string {
  if (code.startsWith("cash:") || code.startsWith("asset:")) return "ASSET";
  if (code.startsWith("liability:")) return "LIABILITY";
  if (code.startsWith("income:")) return "INCOME";
  if (code.startsWith("expense:")) return "EXPENSE";
  return "EQUITY";
}

export interface PlatformPairInput {
  /** Deterministic and unique per real-world event. This is the whole idempotency guarantee. */
  ref: string;
  kind: string;
  debitCode: string;
  creditCode: string;
  amountMinor: number;
  sourceTable: string;
  sourceId: string;
  metadata?: Record<string, unknown>;
}

/**
 * Post one balanced platform-to-platform pair. Returns whether it wrote anything.
 *
 * `false` means either "already posted under this ref" or "could not post"; the two are
 * distinguished in the log, not in the return value, because no caller should behave differently.
 */
export async function postPlatformPair(input: PlatformPairInput): Promise<boolean> {
  if (!Number.isFinite(input.amountMinor) || input.amountMinor <= 0) return false;
  try {
    const result: any = await db.execute(
      POST_PAIR_SQL({
        ref: input.ref,
        kind: input.kind,
        debitCode: input.debitCode,
        creditCode: input.creditCode,
        amountMinor: Math.round(input.amountMinor),
        sourceTable: input.sourceTable,
        sourceId: input.sourceId,
        metadata: input.metadata ?? {},
      }),
    );
    const rows = (result?.rows ?? result) as Array<{ posted: string | number }>;
    return Number(rows?.[0]?.posted ?? 0) !== 0;
  } catch (e: any) {
    console.error(
      `[Ledger] platform pair ${input.ref} (${input.debitCode} → ${input.creditCode}) failed: ${e?.message}`,
    );
    return false;
  }
}

/**
 * Journal a bank transfer that the provider has confirmed SUCCESS.
 *
 * Two pairs, because two distinct things become true at once and they belong in different
 * accounts:
 *
 *   1. `DR asset:payouts_in_flight / CR cash:psb:float` for the payout amount — the money we had
 *      encumbered at dispatch has now actually left our float.
 *   2. `DR asset:payouts_in_flight / CR income:fees` for the fee — the customer was debited
 *      amount+fee as one figure, so the fee is sitting in the in-flight account with the payout.
 *      This is where it becomes revenue.
 *
 * Together they relieve exactly the gross the trigger encumbered, so `asset:payouts_in_flight`
 * returns to zero for a settled transfer and means what its name says: money currently in flight.
 *
 * ## Why the fee is recognised HERE and not at dispatch
 *
 * Because a dispatched transfer can still fail, and a failed one refunds amount AND fee. Booking
 * the fee at dispatch would recognise revenue that has to be un-recognised on reversal, needing a
 * compensating entry on the failure path. Recognising it on confirmed success means the reversal
 * path needs no fee handling at all: the `reversal` row's own posting relieves the full gross the
 * dispatch encumbered, and no fee was ever booked. Fewer entries, and each one is true when it is
 * written.
 *
 * Note this does NOT tie the journal to real cash on its own. `cash:psb:float` is only ever
 * credited here and is never debited, because nothing journals inbound provider settlement yet —
 * so it trends negative by exactly the total ever paid out. That is a truthful statement of a
 * known gap rather than a new defect, and `ledgerVerify` reports it as an impossible-sign finding.
 */
export async function postTransferSettlement(args: {
  transferId: number;
  amount: string | number;
  fee: string | number;
}): Promise<void> {
  const { transferId } = args;
  let amountMinor = 0;
  let feeMinor = 0;
  try {
    amountMinor = toKobo(args.amount as any);
    feeMinor = toKobo((args.fee ?? 0) as any);
  } catch (e: any) {
    console.error(`[Ledger] transfer ${transferId} settlement not journalled — bad amount: ${e?.message}`);
    return;
  }

  await postPlatformPair({
    ref: `settle:transfer:${transferId}`,
    kind: "transfer_settlement",
    debitCode: "asset:payouts_in_flight",
    creditCode: "cash:psb:float",
    amountMinor,
    sourceTable: "bank_transfers",
    sourceId: String(transferId),
    metadata: { transfer_id: transferId, leg: "payout" },
  });

  if (feeMinor > 0) {
    await postPlatformPair({
      ref: `settle:transfer:${transferId}:fee`,
      kind: "transfer_fee",
      debitCode: "asset:payouts_in_flight",
      creditCode: "income:fees",
      amountMinor: feeMinor,
      sourceTable: "bank_transfers",
      sourceId: String(transferId),
      metadata: { transfer_id: transferId, leg: "fee" },
    });
  }
}

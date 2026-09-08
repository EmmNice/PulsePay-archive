/**
 * Persist WHY a bill ended the way it did, on the transaction row itself.
 *
 * ## The gap this closes
 *
 * Two DStv payments failed and were auto-refunded on 2026-09-08. The owner asked why, and the
 * ledger could not say. `transactions` 129 read:
 *
 *     type=cable  status=refunded
 *     bill_provider NULL   provider_status NULL
 *     gateway_transaction_reference NULL   reconciliation_note NULL
 *
 * The provider's message was not missing. It was returned by the provider module, passed to
 * `recordBillOutcome(provider, status, message)` — and that function writes it into an
 * **in-memory circuit-breaker entry** and discards it. It does not survive a restart and it
 * never reaches the ledger. So the one question a customer or a regulator actually asks about a
 * failed payment — "what happened?" — had no answer anywhere in the system.
 *
 * Every synchronous refund path wrote exactly `{ status: "refunded" }` and nothing else:
 * `doRefund` in psb-bills.ts, vtpass-bills.ts and flutterwave-bills.ts, plus `refundUnvended`
 * in bills.ts. Four places, one omission.
 *
 * ## Why this is a shared function and not four more `set` objects
 *
 * The four refund paths were already four structurally identical copies of the same three lines.
 * Adding three more fields to each would have made four copies of a rule about which column is
 * evidence and which is interpretation — and the dangerous drift is silent: a provider that
 * writes the customer-facing sentence into `provider_status` looks fine until somebody queries
 * that column expecting the provider's own words and gets our apology instead.
 *
 * ## Which column carries what
 *
 * `schema.ts` draws this distinction and it is the whole reason the two columns exist:
 *
 *   `status`              OUR interpretation. Stays in the vocabulary both customer apps
 *                         render — `completed | processing | refunded | failed` — and never
 *                         gains an internal accounting value.
 *   `provider_status`     THE EVIDENCE. The provider's own verdict, in its words. What a human
 *                         reconciling against the provider's dashboard needs to match on.
 *   `reconciliation_note` OUR diagnosis, as a sentence, for whoever reads the row later.
 *   `bill_provider`       WHO. Which provider produced the verdict.
 *
 * ## What this deliberately does NOT set
 *
 * `reconciliation_status`. A refunded bill is *resolved* — the money is back in the customer's
 * wallet and no human has anything to do. `RECONCILIATION_REQUIRED` means the opposite: an
 * outcome nobody can establish, money still committed, a person needed. Marking every ordinary
 * declined vend as requiring reconciliation would bury the handful of rows that genuinely do in
 * a queue of thousands that do not, which is how a reconciliation queue stops being read.
 */
import { and, eq, sql } from "drizzle-orm";
import { transactions } from "@workspace/db";
import { db } from "../db";

/**
 * Cap on the provider's verdict.
 *
 * `provider_status` is plain `text`, so this is not a database constraint — it is a guard against
 * a provider that answers a failure with an HTML error page or a stack trace. A verdict is a code
 * and a short reason; anything longer is not a verdict and storing it whole would push a wall of
 * markup into the admin transaction trace, which renders this column directly.
 */
export const PROVIDER_VERDICT_MAX = 200;

/** Cap on our own sentence. Generous, because it is written by us and read by a human. */
export const RECONCILIATION_NOTE_MAX = 500;

/**
 * Collapse a provider's verdict to something storable.
 *
 * Whitespace is flattened before truncating so a multi-line provider payload does not spend its
 * budget on newlines, and an empty result becomes `null` rather than `""` — the column means
 * "the provider told us nothing" when it is null, and an empty string would read as a verdict
 * that happens to be blank.
 */
export function summariseProviderVerdict(
  raw: string | null | undefined,
  max = PROVIDER_VERDICT_MAX,
): string | null {
  if (raw === null || raw === undefined) return null;
  const flat = String(raw).replace(/\s+/g, " ").trim();
  if (!flat) return null;
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export interface BillRefundRecord {
  transactionId: number;
  /**
   * The provider whose refusal caused the refund, or `null` when no provider ever attempted one.
   *
   * `null` is a real and different answer, not a missing value: it is what `refundUnvended`
   * records, and it means the chain found nobody able to serve the product. Writing a provider
   * name there would claim a vend was attempted and declined, which would send whoever
   * reconciles it to a provider dashboard that has never heard of the reference.
   */
  provider: string | null;
  /** The provider's own verdict — a response code, a status word, its message. */
  evidence?: string | null;
  /** Our diagnosis, as a sentence a human can read months later. */
  note: string;
}

/**
 * Mark a bill refunded AND record why, in one write.
 *
 * ## One statement, not two
 *
 * This replaces a bare `markTx(id, "refunded")`, and it has to remain a single `UPDATE`. The
 * refund credit happens immediately after it, so any window between "status says refunded" and
 * "the reason is recorded" is a window in which a crash produces exactly the row this function
 * exists to abolish — refunded, with no explanation. Two statements would also double the
 * chance of the second one failing and leaving that row behind permanently.
 *
 * It throws on failure, deliberately and unchanged from `markTx`. The caller refunds the wallet
 * *after* this returns, so swallowing an error here would let a refund proceed against a row
 * still marked `completed` — the customer's money back, and the ledger claiming they got their
 * subscription. Failing loudly before the credit keeps those two facts from disagreeing.
 *
 * ## Why two of the three columns are COALESCE and one is not
 *
 * `bill_provider` and `reconciliation_note` are written with `COALESCE(existing, new)`, so an
 * existing value always wins:
 *
 *   - `bill_provider` is a CLAIM. `claimVend` in vtpass-bills.ts sets it under
 *     `WHERE bill_provider IS NULL` precisely so exactly one attempt can own a row, and psb's
 *     `markTx` stamps it alongside the reference. Overwriting it here would let a later refund
 *     reassign a row that another provider had already claimed and possibly vended.
 *   - `reconciliation_note` keeps the FIRST diagnosis. This is the rule `settleVend` already
 *     follows with its `isNull(reconciliationStatus)` predicate: the earliest explanation is the
 *     one nearest the event, and an overwrite would replace "VTpass declined with code 013" with
 *     whatever a later sweep happened to think.
 *
 * `provider_status` is assigned outright, matching `settleVend`, which overwrites it on every
 * requery. It is the LATEST evidence rather than a diagnosis, and for a terminal refund the
 * refusal being recorded here *is* the most recent and most relevant thing the provider said.
 *
 * Doing it with `COALESCE` in SQL rather than read-then-write keeps it one statement and makes
 * it race-free: two concurrent refunds of the same row cannot interleave into a mixture.
 */
function refundSet(record: BillRefundRecord): Record<string, unknown> {
  const evidence = summariseProviderVerdict(record.evidence);
  const note = summariseProviderVerdict(record.note, RECONCILIATION_NOTE_MAX);

  const set: Record<string, unknown> = { status: "refunded" };

  if (evidence) set.providerStatus = evidence;
  if (note) {
    set.reconciliationNote = sql`COALESCE(${transactions.reconciliationNote}, ${note})`;
  }
  if (record.provider) {
    set.billProvider = sql`COALESCE(${transactions.billProvider}, ${record.provider})`;
  }

  return set;
}

export async function markBillRefunded(record: BillRefundRecord): Promise<void> {
  await db
    .update(transactions)
    .set(refundSet(record))
    .where(eq(transactions.id, record.transactionId));
}

/**
 * The same record, for a refund that must first WIN A RACE.
 *
 * ## Why the reconcilers cannot use `markBillRefunded`
 *
 * A synchronous refund happens inside one request that already owns the outcome. A reconciler
 * refund does not: a scheduled sweep, a provider callback and a customer-triggered requery can all
 * decide the same `processing` row has failed, at the same moment. All three provider reconcilers
 * therefore refund with a CONDITIONAL claim — `WHERE status = 'processing' … RETURNING id` — and
 * credit the wallet only if the update returned a row. That predicate is the only thing making
 * "exactly one of them refunds" true, and an unconditional write would silently delete it.
 *
 * So this keeps the claim and adds the record to the same statement. Returning the claim outcome
 * rather than void is what lets the caller keep `if (claimed) refund()`.
 *
 * ## Why the reason belongs here too
 *
 * The reconciler paths were the second half of the same gap. `psb-bills.ts` and `settleVend` do
 * record the provider's verdict — in a separate earlier bookkeeping write — but neither left a
 * `reconciliation_note`, and Flutterwave's reconciler recorded nothing at all: it refunded with a
 * bare `markTx(tx.id, "refunded")`. A customer whose bill was refunded ten minutes later by a
 * sweep had exactly the same unexplainable row as one refunded during the request.
 */
export async function claimBillRefund(
  record: BillRefundRecord & {
    /**
     * The status the row must still be in. Defaults to `processing`, which is what every
     * reconciler requires — a row already `completed` or `refunded` has been decided by somebody
     * else and must not be reopened.
     */
    fromStatus?: string;
  },
): Promise<boolean> {
  const claimed = await db
    .update(transactions)
    .set(refundSet(record))
    .where(
      and(
        eq(transactions.id, record.transactionId),
        eq(transactions.status, record.fromStatus ?? "processing"),
      ),
    )
    .returning({ id: transactions.id });

  return claimed.length > 0;
}

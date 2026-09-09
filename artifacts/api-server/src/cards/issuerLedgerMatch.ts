/**
 * ─────────────────────────────────────────────────────────────────────────────
 * Deciding which issuer ledger entry settles a withdrawal — the pure part.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * Two callers depend on these rules and must never disagree:
 *
 *   - `cards/withdrawalReconciler.ts`, which polls the issuer's ledger and PAYS the customer.
 *   - the admin `GET /api/admin/card-withdrawals/:id/issuer-view` diagnostic, which tells an operator
 *     whether the issuer approved a withdrawal and, if not, why nothing has happened.
 *
 * ## Why this is its own module
 *
 * It started inside `withdrawalReconciler.ts`, which imports `../db` — and `db` throws at import time
 * without `DATABASE_URL`. So the one piece of logic here that is pure arithmetic and string
 * comparison could not be unit-tested without standing up Postgres, and in practice was only ever
 * exercised indirectly through the reconciler's outcomes. The per-entry REASONS, which are the whole
 * value of the diagnostic and the text an operator reads when money is missing, had no direct test at
 * all.
 *
 * A pure decision about money deserves to be testable on its own terms. Nothing in this file touches
 * the database, the network, or the clock.
 *
 * `settlementAmountVerdict` moved here for the same reason and is re-exported from
 * `cards/withdrawal.ts`, so its existing importers are unaffected.
 */

/*
 * The SAME predicate the settlement webhook uses to decide whether an event is a withdrawal.
 * Importing it rather than re-testing the string is what keeps the pushed and polled paths from
 * disagreeing about what counts as a withdrawal.
 */
import { isSwervWithdrawalCategory } from "../payment/adapters/swerv/status";

/**
 * Is a reported settlement amount consistent with what left the card, and what is the shortfall?
 *
 * ONE rule for the webhook path and the reconciler. They arrive at the same question from different
 * directions — a pushed event versus a polled ledger — and a second copy of this arithmetic is
 * exactly the kind of near-duplicate that drifts: the tolerance in one place and not the other, or
 * the provider-fee direction inverted, would either reject every real settlement or pay out more than
 * left the card.
 *
 * The two directions are deliberately asymmetric, and the reasoning is in `matchPendingWithdrawal`'s
 * docblock: less can legitimately come back (the provider deducts its own withdrawal fee en route);
 * more cannot, and means this settlement is not the movement we think it is.
 */
export function settlementAmountVerdict(args: {
  expected: number;
  reported: number;
  tolerance?: number;
}): { consistent: boolean; expected: number; reported: number; providerFee: number } {
  const tolerance = args.tolerance ?? 0.01;
  const expected = args.expected;
  const reported = Number.isFinite(args.reported) ? args.reported : expected;

  if (reported > expected + tolerance) {
    return { consistent: false, expected, reported, providerFee: 0 };
  }
  return {
    consistent: true,
    expected,
    reported,
    providerFee: parseFloat(Math.max(0, expected - reported).toFixed(4)),
  };
}
/** One entry of the issuer's own transaction list, as the adapter hands it to us. */
export type IssuerLedgerEntry = {
  id?: string;
  status?: string;
  amount?: number;
  /** The provider's own word for the kind of movement — see CardTransactionDTO.category. */
  category?: string | null;
  date?: string;
};

/** Why one ledger entry is, or is not, the settlement for a given withdrawal. */
export type LedgerEntryVerdict = {
  id: string | null;
  category: string | null;
  status: string | null;
  amount: number | null;
  date: string | null;
  /** `match` — this is the one. `candidate` — passes every test but is not alone. `rejected` — no. */
  verdict: "match" | "candidate" | "rejected";
  /** Human-readable reasons, in the order they were tested. Empty for an exact id match. */
  reasons: string[];
};

export type LedgerAnalysis = {
  match: IssuerLedgerEntry | undefined;
  matchedBy: "id" | "category";
  /** More than one indistinguishable candidate: genuinely unmatchable, never guessed. */
  ambiguous: boolean;
  candidates: IssuerLedgerEntry[];
  /** Every entry the issuer returned, with a verdict — the diagnostic's whole value. */
  entries: LedgerEntryVerdict[];
};

/**
 * Decide which issuer ledger entry settles a withdrawal, and explain every entry that does not.
 *
 * Pure: no database, no network. Extracted from the reconciler loop so that the admin
 * `issuer-view` endpoint answers "did the issuer approve this?" with the same rules that decide
 * whether the customer gets paid, rather than a second implementation that can drift from it.
 *
 * ## The two tiers, unchanged
 *
 * **By the provider's transaction id**, when we recorded one at authorisation. Exact.
 *
 * **By the provider's own CATEGORY**, only when we did not. Four conditions, all required:
 *
 *   1. The category explicitly says withdrawal — `isSwervWithdrawalCategory`, the same predicate the
 *      settlement webhook uses. Absent or unrecognised is "cannot tell", never "probably".
 *   2. The amount is consistent with what left the card, through the shared verdict.
 *   3. The entry is not OLDER than the withdrawal, so last month's withdrawal of the same size
 *      cannot settle this one. One minute of skew, because the provider timestamps on its side.
 *   4. EXACTLY ONE candidate survives. Two indistinguishable withdrawals mean we cannot tell which
 *      settled, and guessing is how one credit gets applied twice.
 *
 * Note the deliberate asymmetry: if an id WAS recorded and is absent from the ledger, tier two is
 * NOT attempted. A recorded id that the issuer does not know about is a discrepancy to investigate,
 * not an invitation to match something else by shape.
 */
export function analyseLedgerForWithdrawal(
  row: { amount: unknown; createdAt?: Date | string | null; providerTransactionId?: string | null },
  ledger: IssuerLedgerEntry[],
): LedgerAnalysis {
  const expected = parseFloat(String(row.amount));
  const authorisedAt = row.createdAt ? new Date(row.createdAt).getTime() : 0;
  const recordedId = row.providerTransactionId ?? null;

  const describe = (t: IssuerLedgerEntry): Omit<LedgerEntryVerdict, "verdict" | "reasons"> => ({
    id: t?.id ?? null,
    category: t?.category ?? null,
    status: t?.status == null ? null : String(t.status).toUpperCase(),
    amount: Number.isFinite(Number(t?.amount)) ? Number(t.amount) : null,
    date: t?.date ?? null,
  });

  // ── Tier 1: the recorded id ────────────────────────────────────────────────
  if (recordedId) {
    const hit = ledger.find((t) => (t?.id ?? "") === recordedId);
    return {
      match: hit,
      matchedBy: "id",
      ambiguous: false,
      candidates: hit ? [hit] : [],
      entries: ledger.map((t) => {
        const base = describe(t);
        return base.id === recordedId
          ? { ...base, verdict: "match" as const, reasons: [] }
          : {
              ...base,
              verdict: "rejected" as const,
              reasons: [
                `this withdrawal was authorised as issuer transaction ${recordedId}, and that is ` +
                  `what must settle it — an entry with a different id is a different movement`,
              ],
            };
      }),
    };
  }

  // ── Tier 2: the provider's category, plus amount and time ──────────────────
  const entries: LedgerEntryVerdict[] = ledger.map((t) => {
    const base = describe(t);
    const reasons: string[] = [];

    if (!isSwervWithdrawalCategory(t?.category)) {
      reasons.push(
        base.category
          ? `category is "${base.category}", not a withdrawal — crediting this would pay the ` +
            `customer for money they spent`
          : `the issuer did not say what kind of movement this is, and absent is "cannot tell"`,
      );
    }

    const amountVerdict = settlementAmountVerdict({ expected, reported: Number(t?.amount) });
    if (!amountVerdict.consistent) {
      reasons.push(
        `amount ${amountVerdict.reported} is not consistent with the ${amountVerdict.expected} ` +
          `that left the card`,
      );
    }

    const at = t?.date ? new Date(t.date).getTime() : NaN;
    if (Number.isFinite(at) && at < authorisedAt - 60_000) {
      reasons.push(`dated before this withdrawal was authorised, so it is an earlier movement`);
    }

    return { ...base, verdict: reasons.length ? ("rejected" as const) : ("candidate" as const), reasons };
  });

  const candidates = ledger.filter((_, i) => entries[i].verdict === "candidate");

  if (candidates.length === 1) {
    const idx = entries.findIndex((e) => e.verdict === "candidate");
    entries[idx] = { ...entries[idx], verdict: "match" };
    return { match: candidates[0], matchedBy: "category", ambiguous: false, candidates, entries };
  }

  return {
    match: undefined,
    matchedBy: "category",
    ambiguous: candidates.length > 1,
    candidates,
    entries,
  };
}

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * The provider's own transaction id, or nothing.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * One rule, in one place, for the only identifier this codebase allows a financial decision to be
 * made on. Two callers need it and must never disagree:
 *
 *   - `payment/adapters/SwervAdapter.ts`, projecting an issuer ledger row onto `CardTransactionDTO`;
 *   - `cards/fundingReconciler.ts`, deciding whether a funding is present in that ledger — a
 *     decision that ends in `SETTLE_SUCCESS` or in a naira refund being queued.
 *
 * ## Why coercion, and why only these types
 *
 * The comparison in the reconciler was tightened from `String(t.id).trim() === expected` to
 * `typeof t.id === "string" && ...`. The intent was right — refuse anything that is not an
 * identifier — but the effect on a JSON number was the opposite of safe. A numeric `"id": 918273`
 * on the wire stopped comparing as EQUAL and also stopped comparing as different: the entry became
 * invisible, the funding read as absent from the issuer's history, and past the grace window
 * `decideFundingAction` turns absence into `FLAG_FOR_REFUND`. A funding that DID settle could be
 * queued for a naira refund because of a JSON type.
 *
 * So a number is accepted, and a bigint with it — `JSON.parse` reviver or a driver returning a
 * 64-bit id as bigint is plausible enough that silently dropping it would be the same defect again.
 * Everything else is refused rather than stringified: `null`, `undefined`, `""`, `"  "`, a boolean,
 * an object, `NaN`, `Infinity`. `String({})` is `"[object Object]"`, which would happily equal
 * another `"[object Object]"` — a coercion that manufactures matches is worse than one that drops
 * them.
 *
 * Nothing here reads, or may ever read, a `reference`.
 */

/**
 * The exact provider transaction id carried by a value, trimmed, or null when the value cannot be
 * one.
 *
 * Null means "this proves no identity". It never means "empty id" — a caller must not compare with
 * it, and both callers here treat null as absent.
 */
export function exactProviderTransactionId(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed === "" ? null : trimmed;
  }
  /*
   * A JSON number. Integral values only: a fractional or non-finite "id" is not an identifier, and
   * `String(1e21)` is `"1e+21"`, which would never equal the digits the provider printed.
   */
  if (typeof value === "number") {
    return Number.isSafeInteger(value) ? String(value) : null;
  }
  if (typeof value === "bigint") return value.toString();
  return null;
}

/** An issuer ledger entry, as far as identity is concerned. Amount, time and reference are absent. */
export interface IssuerTransactionIdentity {
  /**
   * The provider's PRIMARY transaction id, as the adapter declared it.
   *
   * `null` is a statement — "this row has no transaction id" — and is honoured as such. An adapter
   * that has not been taught this field leaves it `undefined`, which is the only case where `id`
   * below is consulted.
   */
  providerTransactionId?: string | number | bigint | null;
  /** The legacy display/identity field. May be a provider reference on adapters without the above. */
  id?: unknown;
}

/**
 * The exact transaction id of one issuer ledger entry.
 *
 * Prefers the dedicated field, which never falls back to a reference. `id` is consulted ONLY when
 * that field is absent from the object entirely — an adapter or fixture that predates it — because
 * on Swerv `id` is `t.id ?? t.reference`, and a reference reaching an identity comparison is the
 * thing this codebase refuses everywhere else.
 */
export function issuerLedgerTransactionId(entry: IssuerTransactionIdentity | null | undefined): string | null {
  if (!entry) return null;
  if (entry.providerTransactionId !== undefined) {
    return exactProviderTransactionId(entry.providerTransactionId);
  }
  return exactProviderTransactionId(entry.id);
}

/**
 * Does this ledger entry carry exactly this transaction id?
 *
 * Both sides trimmed, compared as strings, case-sensitive — a provider id is opaque and two ids
 * differing only in case are two ids. An absent id on either side is never a match.
 */
export function matchesExactProviderTransactionId(
  entry: IssuerTransactionIdentity | null | undefined,
  exactProviderTransactionIdToMatch: string | null | undefined,
): boolean {
  const expected = exactProviderTransactionId(exactProviderTransactionIdToMatch);
  if (!expected) return false;
  const actual = issuerLedgerTransactionId(entry);
  return actual !== null && actual === expected;
}

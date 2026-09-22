/**
 * The one reference a customer is shown for a transaction.
 *
 * ## Why this module exists
 *
 * The logic was already written, in `email.ts`, and its own docblock claimed the reference it
 * produces is "the same transaction always produces the same reference, on the email, in the
 * app and on the receipt". Two of those three were true. The APP never called it — nothing
 * outside `email.ts` could, because that module transitively reaches the database layer and
 * throws at import time without `DATABASE_URL`, so the API layer could not import it and no
 * unit test could reach it either.
 *
 * Extracted here as pure functions, for the reason this codebase already records twice
 * (`cards/issuerLedgerMatch.ts`, `inbound/psbLedgerEntry.ts`): logic worth testing must not
 * live in a module that imports `../db`. `email.ts` now re-exports from here, so its three
 * call sites are unchanged and its claim is finally true.
 *
 * ## What a customer actually saw before
 *
 * A vault deposit's detail screen showed:
 *
 *     Reference    f5a58724-351a-4d6a-…
 *
 * That is `transactions.wallet_transaction_reference`, a UUID. It is a perfectly good
 * identifier — unique, immutable, indexed — and it is the deliberate fallback documented in
 * `withCounterparties`: an internal key like `VAULT-AF-12-2026-09-18` is correctly dropped
 * rather than shown, and the wallet reference stands in.
 *
 * The problem is not correctness, it is that a UUID is not a reference a person can USE. A
 * customer on the phone to support cannot read out thirty-six hex characters, and a customer
 * checking a statement against their own records cannot match one by eye. Every bank gives
 * them something short instead, which is what `TXN-20260918-0146` is.
 *
 * Nothing is lost: the wallet UUID is still returned and the clients still render it, as
 * "Transaction ID" rather than as "Reference".
 */

/**
 * Format a transaction's own identity as a readable reference: `TXN-YYYYMMDD-NNNN`.
 *
 * Deterministic — same transaction, same reference, forever — and the id is recoverable from
 * it, so support can find the row. A random suffix would satisfy the shape and be useless.
 *
 * Four digits, zero-padded, taken from the id itself rather than a hash. An id under 10,000
 * appears in full, so the reference is trivially reversible for the rows this covers. Beyond
 * that the last four are kept: the date narrows it, and a collision means an agent checks two
 * rows rather than none. That is also why this is the DISPLAY reference and the UUID remains
 * on the row — the short form is for humans, the UUID is the one that is guaranteed unique.
 */
export function formatTransactionReference(opts: {
  transactionId?: number | string | null;
  /** The transaction's own date. Defaults to now, for callers that have no row. */
  at?: Date;
}): string {
  const at = opts.at ?? new Date();
  const day = `${at.getFullYear()}${String(at.getMonth() + 1).padStart(2, "0")}${String(
    at.getDate(),
  ).padStart(2, "0")}`;

  const digits = String(opts.transactionId ?? "").replace(/\D/g, "");
  const tail = digits ? digits.slice(-4).padStart(4, "0") : "0000";
  return `TXN-${day}-${tail}`;
}

/**
 * The reference to show, preferring a real one.
 *
 * A provider or ledger reference always wins: it is the value the other side of the
 * transaction knows it by, so it is the one worth quoting. The derived form is only for rows
 * that have none — internal transfers, vault movements, fee lines, adjustments.
 *
 * `reference` must already have been filtered for internal keys before it reaches here.
 * `withCounterparties` does that, and passing an unfiltered `gatewayTransactionReference`
 * would print `VAULT-AF-12-…` or `XFER-REFUND-7` at a customer — the exact leak that
 * `isInternalReference` exists to stop.
 */
export function customerReference(opts: {
  /** The ledger or provider reference, if the row has one. Always preferred. */
  reference?: string | null;
  /** `transactions.id`. The fallback's payload. */
  transactionId?: number | string | null;
  /** Defaults to now. The date the customer will look for. */
  at?: Date;
}): string {
  const real = String(opts.reference ?? "").trim();
  if (real) return real;
  return formatTransactionReference(opts);
}

/** Coerce whatever the row carries for its timestamp into a Date, or undefined. */
export function referenceDate(at: Date | string | null | undefined): Date | undefined {
  if (!at) return undefined;
  const d = at instanceof Date ? at : new Date(at);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

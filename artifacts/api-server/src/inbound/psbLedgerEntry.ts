/**
 * ─────────────────────────────────────────────────────────────────────────────
 * Reading a 9PSB `wallet_transactions` entry — the pure part.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * Separated from `fundingReconciler.ts` because that module imports `../db`, which throws at import
 * time without `DATABASE_URL`. These three decisions are the safety-critical ones — what counts as
 * money coming in, which reference identifies it, and how the envelope is read — and they are pure
 * string and shape handling. Keeping them here means they can be unit-tested without standing up
 * Postgres, which is the same reason `cards/issuerLedgerMatch.ts` exists.
 *
 * ## The asymmetry every function here obeys
 *
 * A false positive is worse than a false negative. Reporting a credit as "owed to the customer" when it
 * is not leads an operator to pay money that was never missing; missing a credit means the next sweep
 * catches it. So anything not positively identified resolves to "no" or "cannot tell", never to a
 * confident match.
 */

/**
 * Pull the entry list out of 9PSB's envelope.
 *
 * The shape observed against the sandbox with the deployment's own credentials is
 * `{ status, message, data: { responseCode, successful, message: [] } }` — the array sits under
 * `data.message`, which reads like a mistake in their API but is what they send. Encoded from evidence
 * rather than from the documentation.
 *
 * Returns `null` for an unrecognised shape. That distinction protects us: an envelope we cannot read
 * must never look like "no transactions", or every account would be reported as reconciled while we
 * were seeing nothing at all.
 */
export function extractEntries(envelope: unknown): unknown[] | null {
  const env = envelope as Record<string, any> | null | undefined;
  if (!env || typeof env !== "object") return null;
  const candidates = [env.data?.message, env.data?.transactions, env.data, env.transactions, env.message];
  for (const c of candidates) if (Array.isArray(c)) return c;
  return null;
}

/**
 * Is this entry money coming IN?
 *
 * Deliberately strict. An explicit debit marker wins over anything credit-ish elsewhere in the row, and
 * an unlabelled entry is NOT a credit — see the asymmetry in the module docblock.
 */
export function isCreditEntry(entry: unknown): boolean {
  const e = entry as Record<string, any> | null;
  if (!e || typeof e !== "object") return false;
  const markers = [e.transactionType, e.type, e.drCr, e.debitCreditIndicator, e.direction]
    .filter((v) => typeof v === "string")
    .map((v) => v.toUpperCase());
  // Debit checked FIRST, so a row carrying both is never read as incoming.
  if (markers.some((v) => v === "D" || v === "DR" || v.includes("DEBIT"))) return false;
  if (markers.some((v) => v === "C" || v === "CR" || v.includes("CREDIT"))) return true;
  return false;
}

/**
 * The 9PSB reference on an entry, if one can be identified.
 *
 * ## Why the key list is closed
 *
 * This is the crux of not double-crediting. The webhook path records a credit under the marker
 * `psb_ref:<sessionRef>` — `creditNoteTag()` — and that marker is protected by the partial unique index
 * `uniq_transactions_credit_marker`. If reconciliation derived a reference from a DIFFERENT key, it
 * would look for a marker that does not exist, report the credit as missing, and any credit made on
 * that basis would write a second marker the index could not catch. A webhook arriving later would then
 * pay the same money twice.
 *
 * So only keys the webhook path also treats as the session reference are accepted, the session id is
 * preferred when several are present, and anything else returns null — reported as
 * `no_identifiable_reference` rather than matched on amount. Matching an inflow by amount is exactly how
 * one credit becomes two.
 */
export function entryReference(entry: unknown): string | null {
  const e = entry as Record<string, any> | null;
  if (!e || typeof e !== "object") return null;
  for (const key of [
    // Session id first: it is what 9PSB's own webhook uses, so it is what the marker is built from.
    "nipsessionid",
    "nipSessionId",
    "sessionId",
    "sessionID",
    "externalreference",
    "externalReference",
    "transactionref",
    "transactionRef",
    "reference",
  ]) {
    const v = e[key];
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
  }
  return null;
}

/** The credited amount, or null when no positive amount can be read. */
export function entryAmount(entry: unknown): number | null {
  const e = entry as Record<string, any> | null;
  if (!e || typeof e !== "object") return null;
  for (const key of ["amount", "transactionAmount", "amountPaid", "credit"]) {
    const n = Number(e[key]);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

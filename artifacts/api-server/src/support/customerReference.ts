/**
 * A transaction reference a customer can read out, instead of a raw UUID.
 *
 * ## The report
 *
 * > "This our reference ticket, I don't like how it looks. I want more standard — accept it's same
 * > reference as our providers."
 *
 * The case screen showed:
 *
 *     Reference   ba0b130f-c019-433a-8616-1a4de9b0e38b
 *
 * That is `transactions.wallet_transaction_reference`, a Postgres `gen_random_uuid()` default. It is a
 * perfectly good primary key and a terrible thing to show a person. Thirty-six characters of hex wrap
 * onto two lines, cannot be read down a phone line, cannot be checked for a typo, and — the part that
 * matters for support — cannot be compared by eye against the reference a customer is holding.
 *
 * The case's OWN reference on the same screen is `PP-541461`. So the screen taught the customer that
 * PulsePay references look like `PP-######`, then showed them a UUID for the transaction the case is
 * about.
 *
 * ## What "same as our providers" means here
 *
 * The house style already exists and is used everywhere else: `PP-XFER-<id>` for a transfer sent to
 * the bank rail, `9P<kind><id>` for a 9PSB bill, `PP-######` for a case, `PP` + base32 for a
 * customer-facing transfer reference. Short, prefixed, uppercase, unambiguous when spoken.
 *
 * So a transaction gets `REF-PP-<id>`: the ledger row's own primary key, which is already unique,
 * already immutable, already the thing every internal tool searches by, and short enough to say aloud.
 *
 * ## Why the UUID is not thrown away
 *
 * It stays available and it stays the value that `findTransactionByReference` accepts, because it is
 * what older receipts, emails and screenshots carry. This is a DISPLAY format layered over the same
 * row, not a migration — nothing is rewritten, no column changes, and a customer quoting either form
 * is understood.
 *
 * A shared module rather than a formatter in the screen, because a reference the customer reads out
 * and a reference support searches for have to be the same string. The parser and the formatter living
 * side by side is what keeps that true.
 */

/** The prefix, and the reason the whole thing is uppercase: it gets read down a phone line. */
const CUSTOMER_REF_PREFIX = "REF-PP-";

/**
 * Format a ledger row id as the reference a customer sees.
 *
 * Deliberately not zero-padded to a fixed width. A padded `REF-PP-000541` invites somebody to read
 * the padding as significant, and the ids are already six digits at this platform's volume; the day
 * they are seven, a padded scheme would either overflow its width or silently change shape.
 */
export function formatCustomerTransactionReference(
  transactionId: number | null | undefined,
): string | null {
  if (typeof transactionId !== "number" || !Number.isFinite(transactionId) || transactionId <= 0) {
    return null;
  }
  return `${CUSTOMER_REF_PREFIX}${transactionId}`;
}

/**
 * Read a customer reference back to a ledger row id.
 *
 * Tolerant in exactly the ways a human retyping from a screenshot needs, and no further:
 *
 *   · case-insensitive, because the prefix is uppercase and nobody types it that way;
 *   · surrounding whitespace trimmed, and internal spaces removed, because a long digit run gets
 *     read out in groups and typed back the same way;
 *   · nothing else. No fuzzy matching, no partial matching.
 *
 * ## The `REF-` is REQUIRED, and that is not pedantry
 *
 * A support case's own reference is `PP-541461` — the same shape, in the same product, on the same
 * screen. Accepting a bare `PP-541461` as a transaction reference would mean an agent pasting a CASE
 * id and silently resolving it to whatever ledger row happens to have that primary key, then
 * attaching that stranger's payment as the evidence on a dispute. The ownership check would catch
 * most of those and it must not be the thing standing between a typo and wrong evidence.
 *
 * So the two namespaces are kept distinct by the prefix, which is the entire reason `REF-` is there.
 * A reference that does not parse returns `null` and the caller falls through to its other lookups —
 * recoverable. Resolving a mistyped reference to the WRONG transaction is not.
 */
export function parseCustomerTransactionReference(
  reference: string | null | undefined,
): number | null {
  const raw = String(reference ?? "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "");
  if (raw === "") return null;
  const m = /^REF-PP-(\d{1,12})$/.exec(raw);
  if (!m) return null;
  const id = Number(m[1]);
  return Number.isFinite(id) && id > 0 ? id : null;
}

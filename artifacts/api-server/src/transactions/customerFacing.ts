/**
 * Cleaning a stored ledger row's free text before it reaches a customer.
 *
 * ## Why this is server-side, and why it mirrors the mobile copy
 *
 * A reversal row carries a note written for operations ("Refund (admin-approved) — transfer to X
 * failed.") and a gateway reference that is an internal reconciliation key ("XFER-REFUND-7"). Both
 * were reported as showing on a receipt. The mobile app already sanitises them on render
 * (`pulsepay-mobile/lib/customerFacing.ts`), but the WEB app renders the API response directly and
 * the SERVER passed these fields through raw — so the web transaction detail still showed them, and
 * so did every historical row, because the source-side note change only affects NEW refunds.
 *
 * Doing it HERE, in the one serializer every customer transaction read passes through
 * (`withCounterparties`), fixes all of that at once: web, mobile (belt-and-braces), and every row
 * already in the ledger — because it runs on read, not on write. It deliberately mirrors the mobile
 * logic rather than sharing it, for the same reason the brand mark is duplicated across the two
 * apps: there is no shared runtime package, and `transactions/__tests__/customerFacing.test.ts`
 * pins the two to the same behaviour.
 *
 * NOT applied to admin/reconciliation surfaces — those have their own endpoints and an investigator
 * SHOULD see the internal reference. This is the customer path only.
 */

/** Internal parentheticals that describe HOW something was actioned, not WHAT happened. */
const INTERNAL_NOTE_TOKENS = [
  /\s*\((?:admin[-\s]?approved|admin|system|auto(?:mated)?|manual)\)/gi,
];

/**
 * A transaction note, cleaned for a customer to read.
 *
 * Removes internal parentheticals and tidies the punctuation they leave behind, so
 * "Refund (admin-approved) — transfer to X failed." reads "Refund — transfer to X failed."
 * Everything else — the recipient, the account number, the reason — is left exactly as written.
 */
export function sanitizeCustomerNote(note: string | null | undefined): string {
  let text = String(note ?? "");
  if (!text.trim()) return "";
  for (const pattern of INTERNAL_NOTE_TOKENS) text = text.replace(pattern, "");
  return text
    .replace(/\s{2,}/g, " ")
    .replace(/^\s*[—-]\s*/, "")
    .trim();
}

/**
 * References PulsePay generates for its OWN reconciliation, which a customer should never be shown
 * as "the reference":
 *
 *   - `XFER-REFUND-<id>` — the credit that returns a failed transfer (the reported one)
 *   - `REFUND-<txId>`    — the bill-refund credit
 *   - `VAULT-AF-<id>-…`  — an auto-fund occurrence's ledger reference
 *
 * Deliberately NOT `PP-XFER-<id>`: that is a transfer's own reference, and `withCounterparties`
 * already substitutes it with the customer-facing `publicReference`. When a reference IS internal,
 * the serializer drops it so the client falls back to the transaction's own wallet reference.
 */
export function isInternalReference(reference: string | null | undefined): boolean {
  if (!reference) return false;
  return /^(XFER-REFUND-|REFUND-|VAULT-AF-)/.test(reference);
}

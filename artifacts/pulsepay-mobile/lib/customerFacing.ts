/**
 * Making a stored ledger row presentable to the customer who owns it.
 *
 * Two things leak internal machinery onto the transaction detail and the shared receipt, and both
 * were reported directly ("why will customer be seeing admin refund", "why the reference still
 * showing"). The server side is fixed at the source going forward, but a receipt is built from the
 * row that already exists — a refund from last week keeps the note it was written with — so the
 * display has to clean these too. That is what this module is: it runs on read, so it fixes history
 * as well as new rows, and it ships to devices over-the-air rather than waiting on a redeploy.
 *
 * Pure and import-free, for the reason the rest of `lib/` documents: a test that imports a screen
 * drags the expo-router JSX transform the runner rejects.
 */

/**
 * Internal parentheticals that describe HOW something was actioned, not WHAT happened.
 *
 * "(admin-approved)" is the one that was reported: it sat in a refund note on a receipt a customer
 * keeps and forwards, and it is operations vocabulary — worse, it became untrue the moment refunds
 * started being returned automatically with no admin involved. The others are the same shape and
 * are stripped pre-emptively so a future note carrying them cannot reach a customer either.
 */
const INTERNAL_NOTE_TOKENS = [
  /\s*\((?:admin[-\s]?approved|admin|system|auto(?:mated)?|manual)\)/gi,
];

/**
 * A transaction note, cleaned for a customer to read.
 *
 * Removes internal parentheticals and tidies the punctuation they leave behind — a dangling " — "
 * at the very start, or a double space mid-sentence — so "Refund (admin-approved) — transfer to X
 * failed." reads "Refund — transfer to X failed." Everything else is left exactly as written: the
 * recipient, the account number, the reason. The goal is to remove the leak, not to rewrite the
 * customer's own record of what happened.
 */
export function sanitizeCustomerNote(note: string | null | undefined): string {
  let text = String(note ?? '');
  if (!text.trim()) return '';
  for (const pattern of INTERNAL_NOTE_TOKENS) text = text.replace(pattern, '');
  return text
    .replace(/\s{2,}/g, ' ')
    // A parenthetical removed from the front can strand a leading separator: "Refund — …" is fine,
    // " — transfer …" is not.
    .replace(/^\s*[—-]\s*/, '')
    .trim();
}

/**
 * References PulsePay generates for its OWN reconciliation, which a customer should never be shown
 * as "the reference".
 *
 *   - `XFER-REFUND-<id>` — the credit that returns a failed transfer. This is the one reported: it
 *     surfaced as "Reference: XFER-REFUND-7" on a reversal, exposing the internal refund scheme and
 *     the underlying transfer id.
 *   - `REFUND-<txId>` — the bill-refund credit, same shape, same reason.
 *   - `VAULT-AF-<id>-<key>` — an auto-fund occurrence's ledger reference.
 *
 * Deliberately NOT `PP-XFER-<id>`. That is a transfer's own reference, shown on the success screen
 * and treated as the customer-facing reference since #503 — hiding it would undo that and leave a
 * transfer with no reference at all. This function is about references that identify an internal
 * COMPENSATING entry, not the transaction the customer actually initiated.
 *
 * When the gateway reference is internal, the surfaces fall back to the transaction's own
 * `walletTransactionReference`, which is unique, stable and already what every non-gateway
 * transaction (a vault deposit, say) shows as its reference — so the reversal stops being the odd
 * one out.
 */
export function isInternalReference(reference: string | null | undefined): boolean {
  if (!reference) return false;
  return /^(XFER-REFUND-|REFUND-|VAULT-AF-)/.test(reference);
}

/**
 * The gateway reference to SHOW a customer, or `null` when the only one we have is internal.
 *
 * A thin wrapper so callers do not each re-implement "show it unless it is internal", and so the
 * intent reads at the call site.
 */
export function customerGatewayReference(reference: string | null | undefined): string | null {
  if (!reference || isInternalReference(reference)) return null;
  return reference;
}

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
 * An account or phone number reduced to its last four digits: `•••• 3210`.
 * ─────────────────────────────────────────────────────────────────────────────
 * Customer-facing surfaces only. The admin transaction view reads full numbers, because support and
 * disputes need them.
 *
 * ## Why the last four rather than hiding it
 *
 * The tail is what makes the row useful — it is how a customer confirms the transfer went to the
 * account they meant, or that they topped up the right line. The full number adds nothing to that
 * check and is the part worth not publishing: these screens get screenshotted and receipts get
 * forwarded, and the beneficiary's NAME is already on the row doing the work of proving who was paid.
 *
 * Digits only, so a number written with spaces masks identically to one without. Four digits or fewer
 * is returned unchanged — masking `1234` reveals nothing and looks broken — and a value with no
 * digits at all comes back trimmed rather than turned into a row of dots.
 */
export function maskTail(value: string | null | undefined): string | null {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const digits = raw.replace(/\D+/g, '');
  if (digits.length <= 4) return raw;
  return `\u2022\u2022\u2022\u2022 ${digits.slice(-4)}`;
}

/**
 * Mask the account number a bank-transfer note carries inside it.
 *
 * The server writes a transfer note as `Bank transfer to FATAI GANIU (1100011303) — rent`, so the
 * note republishes in prose the number the row shows in its own masked field. This masks runs of
 * seven or more digits, which covers a ten-digit NUBAN and an eleven-digit phone while leaving a
 * short reference and any comma/decimal amount alone.
 *
 * ## Why it takes the transaction type
 *
 * Because it must NOT run on every note. An electricity note carries the METER number
 * (`for Meter: 1111111111111`) and a cable note the smartcard — both are things the customer needs in
 * full to check against the meter or the decoder, and neither identifies a bank account. So this is
 * scoped to transfers, where the digit run genuinely is an account number.
 */
export function maskAccountsInTransferNote(
  note: string | null | undefined,
  type: string | null | undefined,
): string {
  const text = String(note ?? '');
  if (!text) return '';
  if (!/transfer/i.test(String(type ?? ''))) return text;
  return maskDigitRuns(text);
}

/**
 * Mask every run of seven or more digits in free text, leaving the last four of each.
 *
 * The primitive behind `maskAccountsInTransferNote`, exported so the receipt's unparsed-note fallback
 * uses the same rule and the same `•••• 1234` shape rather than a second implementation of it.
 *
 * Seven is the floor on purpose: a ten-digit NUBAN and an eleven-digit phone are caught, while a short
 * reference and any amount written with a comma or a decimal point are not.
 */
export function maskDigitRuns(text: string): string {
  return String(text ?? '').replace(/\d{7,}/g, (run) => `\u2022\u2022\u2022\u2022 ${run.slice(-4)}`);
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

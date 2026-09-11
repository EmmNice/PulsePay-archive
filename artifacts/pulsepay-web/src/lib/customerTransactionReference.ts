/**
 * Select the reference that may cross the customer boundary.
 *
 * Bank-transfer ledger rows use PP-XFER-<id> as a private join. API enrichment
 * normally replaces it with the opaque public reference, but this client fails
 * closed in case enrichment is unavailable: only the exact public-reference
 * shape may displace the wallet transaction UUID.
 */
const PUBLIC_TRANSFER_REFERENCE = /^PP[0-9A-HJKMNP-TV-Z]{12}$/;

export function customerTransactionReference(input: {
  type?: string | null;
  gatewayTransactionReference?: string | null;
  walletTransactionReference?: string | null;
}): string | null {
  const walletReference = input.walletTransactionReference || null;
  if (input.type !== "bank_transfer") return walletReference;

  const candidate = input.gatewayTransactionReference;
  return typeof candidate === "string" && PUBLIC_TRANSFER_REFERENCE.test(candidate)
    ? candidate
    : walletReference;
}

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
  /** The server's own answer, derived in `withCounterparties`. Preferred when present. */
  customerReference?: string | null;
}): string | null {
  /*
   * The server now decides this, so take its answer when it gives one.
   *
   * It has to, because the fallback below is `walletTransactionReference` — a UUID, which is a
   * correct identifier and an unusable reference: nobody reads thirty-six hex characters down a
   * phone. The server derives a `TXN-YYYYMMDD-NNNN` form for rows with no provider reference,
   * and deriving it here as well would be a second definition of the same string in a second
   * language, which is how the app and the receipt would come to disagree.
   *
   * Everything below is kept as the fallback for an older response, and it still fails closed:
   * only the exact public-reference shape may displace the wallet UUID.
   */
  if (input.customerReference) return input.customerReference;

  const walletReference = input.walletTransactionReference || null;
  if (input.type !== "bank_transfer") return walletReference;

  const candidate = input.gatewayTransactionReference;
  return typeof candidate === "string" && PUBLIC_TRANSFER_REFERENCE.test(candidate)
    ? candidate
    : walletReference;
}

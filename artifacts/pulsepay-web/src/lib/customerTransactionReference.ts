const PUBLIC_TRANSFER_REFERENCE = /^PP[0-9A-HJKMNP-TV-Z]{12}$/;

export function customerTransactionReference(input: {
  type?: string | null;
  gatewayTransactionReference?: string | null;
  walletTransactionReference?: string | null;
  customerReference?: string | null;
}): string | null {
  if (input.customerReference) return input.customerReference;

  const walletReference = input.walletTransactionReference || null;
  if (input.type !== "bank_transfer") return walletReference;

  const candidate = input.gatewayTransactionReference;
  return typeof candidate === "string" && PUBLIC_TRANSFER_REFERENCE.test(candidate)
    ? candidate
    : walletReference;
}

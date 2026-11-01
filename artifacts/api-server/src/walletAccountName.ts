/**
 * The wallet account name, in the provider's format.
 *
 * 9PSB hold the name on the NUBAN as `PP / SURNAME FIRST MIDDLE`. Other banks return it on a name
 * enquiry and Add money shows it. Opening a wallet and approving a name change both build it here,
 * so the two cannot drift.
 */
export interface WalletNameParts {
  firstName?: string | null;
  middleName?: string | null;
  lastName?: string | null;
}

/** The provider's prefix. Separated so it is stated once. */
export const WALLET_NAME_PREFIX = "PP / ";

/**
 * Surname first, then first name, then middle name, the order 9PSB record.
 * Returns "" when there is no name at all, so callers can decide on a fallback.
 */
export function walletNameBody(parts: WalletNameParts): string {
  return [parts.lastName || "", parts.firstName || "", parts.middleName || ""]
    .filter(Boolean)
    .join(" ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/**
 * The full `PP / ...` account name.
 *
 * `fallback` is used when the customer has no name on file (at opening, the local part of their
 * email), because 9PSB reject an empty account name.
 */
export function walletAccountName(parts: WalletNameParts, fallback?: string | null): string {
  const body = walletNameBody(parts);
  if (body) return `${WALLET_NAME_PREFIX}${body}`;
  const alt = (fallback || "").trim();
  return `${WALLET_NAME_PREFIX}${alt || "USER"}`;
}

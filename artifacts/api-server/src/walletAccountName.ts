/**
 * The wallet account name, in the provider's format.
 *
 * 9PSB hold the name on the NUBAN as `PP / SURNAME FIRST MIDDLE` — the account opened for a customer
 * called Fan Base is held as "PP / Base Fan". That is the string other banks return on a name enquiry
 * and the string shown on Add money, so it is the one that has to change when a name change is
 * approved.
 *
 * ## Why this is a function and not written out at each site
 *
 * It was built inline at wallet-opening time and nowhere else, so an approved name change left the
 * wallet name untouched: the customer's profile said "Godson Chukwuemeka" while their account still
 * read "PP / Base Fan". Deriving it in one place means an approval can rebuild it exactly as opening
 * built it, with no second spelling of the format to drift.
 *
 * Any change to the format here changes both the name new wallets are opened with AND the name an
 * approval writes — which is the point.
 */
export interface WalletNameParts {
  firstName?: string | null;
  middleName?: string | null;
  lastName?: string | null;
}

/** The provider's prefix. Separated so it is stated once. */
export const WALLET_NAME_PREFIX = "PP / ";

/**
 * Surname first, then first name, then middle name — the order 9PSB record.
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
 * `fallback` is used when the customer has no name on file at all — at opening that was the local part
 * of their email, because 9PSB reject an empty account name. A rename always has a name, so the
 * fallback only matters for the opening path.
 */
export function walletAccountName(parts: WalletNameParts, fallback?: string | null): string {
  const body = walletNameBody(parts);
  if (body) return `${WALLET_NAME_PREFIX}${body}`;
  const alt = (fallback || "").trim();
  return `${WALLET_NAME_PREFIX}${alt || "USER"}`;
}

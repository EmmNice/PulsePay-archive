/**
 * Finding an account number in whatever the customer last copied, to offer on transfer screens.
 *
 * The customer still taps to accept and name lookup still confirms the owner. The clipboard can
 * hold passwords, OTPs or messages, so anything uncertain is refused: exactly ten digits (a NUBAN,
 * never a truncated card number), at most one run of digits in the text, and nothing containing
 * an @ or a URL. Anything rejected can still be pasted by hand.
 */

/** A NUBAN is ten digits. Nigerian bank account numbers have no other length. */
const NUBAN_LENGTH = 10;

/** Longer clipboard text is not an account number and is not scanned. */
const MAX_CLIPBOARD_CHARS = 200;

/** Separators a bank or a person might put inside an account number when writing it out. */
const IN_NUMBER_SEPARATORS = /[\s\u00a0-]/g;

/** Text that means the copied content is something other than a bare account number. */
const NOT_AN_ACCOUNT = /[@]|https?:\/\/|www\./i;

/**
 * The account number on the clipboard, or null when there is nothing safe to offer.
 * Accepts spaced or hyphenated forms such as "0123 456 789" and "012-345-6789".
 */
export function accountNumberFromClipboard(raw: string | null | undefined): string | null {
  const text = String(raw ?? "").trim();
  if (!text || text.length > MAX_CLIPBOARD_CHARS) return null;
  if (NOT_AN_ACCOUNT.test(text)) return null;

  /*
   * Strip separators, then require the whole text to be the number. "acct 0123456789 gtb" fails
   * here, because allowing surrounding words means guessing which digits are the account.
   */
  const compact = text.replace(IN_NUMBER_SEPARATORS, "");
  if (new RegExp(`^\\d{${NUBAN_LENGTH}}$`).test(compact)) return compact;

  // A single run of digits in a short sentence is unambiguous. Two or more and this gives up.
  const runs = text.match(/\d+/g) ?? [];
  if (runs.length !== 1) return null;

  const only = runs[0]!;
  return only.length === NUBAN_LENGTH ? only : null;
}

/*
 * Numbers the customer has already accepted or dismissed.
 * Module state rather than a ref because `HomeScreen` remounts on tab switches, and it is shared
 * across the three screens. In memory only, so the same number copied tomorrow is offered again.
 */
const settledAccounts = new Set<string>();

/** Remember that this number has been accepted or dismissed, so it is not offered again. */
export function markClipboardAccountSettled(accountNumber: string): void {
  const digits = String(accountNumber ?? "").replace(/\D/g, "");
  if (digits) settledAccounts.add(digits);
}

export function isClipboardAccountSettled(accountNumber: string): boolean {
  return settledAccounts.has(String(accountNumber ?? "").replace(/\D/g, ""));
}

/** Every number settled so far. Passed to `shouldOfferClipboardAccount`, which stays pure. */
export function settledClipboardAccounts(): string[] {
  return [...settledAccounts];
}

/** Tests only. Module state would otherwise leak between cases. */
export function resetSettledClipboardAccounts(): void {
  settledAccounts.clear();
}

/**
 * Whether a parsed candidate is worth showing: not already typed, dismissed, or the customer's own.
 */
export function shouldOfferClipboardAccount(params: {
  candidate: string | null;
  /** What is already typed in the account field. */
  current: string;
  /** Candidates the customer has dismissed on this screen. */
  dismissed: readonly string[];
  /** The customer's OWN account number, when known. */
  ownAccountNumber?: string | null;
}): boolean {
  const { candidate, current, dismissed, ownAccountNumber } = params;
  if (!candidate) return false;

  // Already typed, or already the thing being resolved. Nothing to offer.
  if (current.replace(/\D/g, "") === candidate) return false;

  // Do not re-offer something they said no to.
  if (dismissed.includes(candidate)) return false;

  // Never offer the customer's own account number; it is the most-copied number in the app.
  const own = String(ownAccountNumber ?? "").replace(/\D/g, "");
  if (own && own === candidate) return false;

  // Only offer into an empty field, so a number being typed is not replaced.
  return current.replace(/\D/g, "").length === 0;
}

/** Grouped for display ("0123 456 789") so a customer can check it against their source. */
export function formatAccountForDisplay(accountNumber: string): string {
  const digits = String(accountNumber ?? "").replace(/\D/g, "");
  if (digits.length !== NUBAN_LENGTH) return digits;
  return `${digits.slice(0, 4)} ${digits.slice(4, 7)} ${digits.slice(7)}`;
}

/**
 * Finding an account number in whatever the customer last copied.
 *
 * ## Why this exists
 *
 * In this market an account number almost never gets typed from memory. It arrives in a WhatsApp
 * message, gets copied, and then retyped digit by digit into the transfer screen — which is both the
 * slowest part of sending money and the only step where a typo sends it to a stranger.
 *
 * So the transfer screens offer what is on the clipboard. The customer still taps to accept it, and
 * the existing name lookup still confirms who owns it before anything moves.
 *
 * ## Why the rules here are deliberately narrow
 *
 * Reading a clipboard means reading whatever the customer last copied, which could be a password, a
 * one-time code, or a private message. None of that should ever reach a text field, so this refuses
 * everything it is not confident about:
 *
 *   - exactly ten digits, which is what a NUBAN is. Not "ten or more", and not a longer string
 *     trimmed down — a 16-digit card number is not an account number and must not become one by
 *     truncation.
 *   - at most one run of digits in the text. "Send 5000 to 0123456789" has two, and guessing which
 *     one is the account is how the amount ends up in the account field.
 *   - nothing that looks like a code being used for something else: a 6-digit OTP is filtered by the
 *     length rule, and anything with an @ or a URL is dropped outright.
 *
 * Everything this rejects, the customer can still paste by hand. A suggestion that is wrong often
 * enough to need checking is worse than no suggestion, because it trains people to tap it without
 * reading.
 */

/** A NUBAN is ten digits. Nigerian bank account numbers have no other length. */
const NUBAN_LENGTH = 10;

/**
 * How much clipboard text to consider at all.
 *
 * A copied paragraph is not somebody trying to paste an account number, and scanning an unbounded
 * string on every screen focus is work for nothing.
 */
const MAX_CLIPBOARD_CHARS = 200;

/** Separators a bank or a person might put inside an account number when writing it out. */
const IN_NUMBER_SEPARATORS = /[\s\u00a0-]/g;

/** Text that means the copied content is something other than a bare account number. */
const NOT_AN_ACCOUNT = /[@]|https?:\/\/|www\./i;

/**
 * The account number on the clipboard, or null when there is nothing safe to offer.
 *
 * Tolerates the formatting people actually use — "0123 456 789" and "012-345-6789" both resolve,
 * because a number copied out of a bank app or a chat often carries spacing. Everything else is
 * refused rather than repaired.
 */
export function accountNumberFromClipboard(raw: string | null | undefined): string | null {
  const text = String(raw ?? "").trim();
  if (!text || text.length > MAX_CLIPBOARD_CHARS) return null;
  if (NOT_AN_ACCOUNT.test(text)) return null;

  /*
   * Strip separators only INSIDE the copied text, then require the whole thing to be the number.
   *
   * Requiring the entire string means "0123456789" and "0123 456 789" work while "acct 0123456789
   * gtb" does not. That looks strict, and it is the point: the moment surrounding words are allowed,
   * something has to decide which run of digits is the account, and that decision is the one that
   * puts money in the wrong place.
   */
  const compact = text.replace(IN_NUMBER_SEPARATORS, "");
  if (new RegExp(`^\\d{${NUBAN_LENGTH}}$`).test(compact)) return compact;

  /*
   * One lone run of digits in a short sentence is still unambiguous — "Please send to 0123456789"
   * has exactly one candidate and no competing number. Two or more and this gives up.
   */
  const runs = text.match(/\d+/g) ?? [];
  if (runs.length !== 1) return null;

  const only = runs[0]!;
  return only.length === NUBAN_LENGTH ? only : null;
}

/*
 * Numbers the customer has already dealt with — accepted or dismissed.
 *
 * ## Why this is module state and not a ref in the component
 *
 * It was a `useRef` per screen, and that was a bug with two faces. `HomeScreen` is keyed on
 * `useScreenInstance('/')`, so leaving home and coming back — including switching tabs — REMOUNTS it
 * and throws the ref away. So a dismissed suggestion came straight back, and one the customer had
 * already tapped reappeared when they returned from the transfer screen. Both read as "the X does not
 * work", and both were the same lost ref.
 *
 * Module state outlives every remount. It is also shared across the three screens, which is the
 * behaviour anyone would expect: dismissing on home should not leave the same prompt waiting on the
 * transfer screen.
 *
 * Scoped to the process, deliberately. Nothing is written to disk — a customer who copies the same
 * number tomorrow is offered it again, which is right, because by then it is a fresh intention.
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
 * Should this candidate actually be offered?
 *
 * Separate from the parsing above because the reasons are different: parsing asks "is this an account
 * number", this asks "is showing it useful". A suggestion the customer has already dismissed, or one
 * they are already looking at, is noise.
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

  /*
   * Never offer the customer their own account number.
   *
   * It is the single most-copied number in the app — the deposit screen and the balance card both
   * have a copy button for it — so without this check the suggestion would appear constantly, on a
   * transfer that cannot succeed anyway.
   */
  const own = String(ownAccountNumber ?? "").replace(/\D/g, "");
  if (own && own === candidate) return false;

  /*
   * Only offer into an empty-ish field. Partially typed digits mean the customer is already entering
   * a number, and replacing it under them is worse than letting them finish.
   */
  return current.replace(/\D/g, "").length === 0;
}

/** Grouped for display — "0123 456 789" — so a customer can check it against their source. */
export function formatAccountForDisplay(accountNumber: string): string {
  const digits = String(accountNumber ?? "").replace(/\D/g, "");
  if (digits.length !== NUBAN_LENGTH) return digits;
  return `${digits.slice(0, 4)} ${digits.slice(4, 7)} ${digits.slice(7)}`;
}

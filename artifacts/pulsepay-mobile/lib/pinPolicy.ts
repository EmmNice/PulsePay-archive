/**
 * Advisory checks on a chosen transaction PIN.
 *
 * The backend's entire validation is `/^\d{4}$/` — there is no weak-PIN rule
 * server-side, so `0000` and `1234` are both accepted for the credential that
 * authorises every payment the customer makes.
 *
 * These checks WARN rather than block, deliberately. Blocking would mean this
 * client enforcing a rule neither the server nor the web app has, so the same PIN
 * could be set on the web and then be unchangeable on Android — a worse outcome
 * than a warning. If the rule is wanted, it belongs in the api-server where both
 * clients inherit it.
 *
 * No React Native imports, so it is unit-testable.
 */

/** Four identical digits: 0000, 1111, … */
function isRepeated(pin: string): boolean {
  return /^(\d)\1{3}$/.test(pin);
}

/** Ascending or descending runs: 1234, 4321, 0123, 9876. */
function isSequential(pin: string): boolean {
  const digits = pin.split('').map(Number);
  const ascending = digits.every((d, i) => i === 0 || d === digits[i - 1] + 1);
  const descending = digits.every((d, i) => i === 0 || d === digits[i - 1] - 1);
  return ascending || descending;
}

/**
 * A repeated pair, such as 1212 or 8989.
 *
 * Worth flagging separately because it is not caught by either rule above and is
 * one of the most commonly chosen "random-looking" patterns.
 */
function isRepeatedPair(pin: string): boolean {
  return pin.length === 4 && pin[0] === pin[2] && pin[1] === pin[3];
}

/**
 * A plausible year, 19xx or 20xx.
 *
 * People pick their birth year, which is frequently guessable from a stolen ID or
 * a social profile — and on this product the customer's date of birth is on file
 * from their BVN check.
 */
function looksLikeYear(pin: string): boolean {
  const n = Number(pin);
  return (n >= 1930 && n <= 2035) || pin.startsWith('19');
}

/** A human-readable reason this PIN is weak, or null when it is fine. */
export function describePinWeakness(pin: string): string | null {
  if (!/^\d{4}$/.test(pin)) return null;

  if (isRepeated(pin)) {
    return 'Four of the same digit is among the first PINs anyone would try. Consider a different one.';
  }
  if (isSequential(pin)) {
    return 'Digits in a row are among the first PINs anyone would try. Consider a different one.';
  }
  if (isRepeatedPair(pin)) {
    return 'A repeating pattern like this is easy to guess. Consider a different one.';
  }
  if (looksLikeYear(pin)) {
    return 'This looks like a year. Birth years are easy to guess — consider a different PIN.';
  }
  return null;
}

/** Whether the PIN is one of the patterns above. */
export function isWeakPin(pin: string): boolean {
  return describePinWeakness(pin) !== null;
}

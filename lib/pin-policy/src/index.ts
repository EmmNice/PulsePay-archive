/**
 * What makes a four-digit PIN a weak choice, shared by the api-server and both clients so they
 * give the same advice. Dependency-free so the server, Vite and Hermes bundles can all use it.
 */

/** Four identical digits: 0000, 1111, … */
function isRepeated(pin: string): boolean {
  return /^(\d)\1{3}$/.test(pin);
}

/** Ascending or descending runs: 1234, 4321, 0123, 9876. */
function isSequential(pin: string): boolean {
  const digits = pin.split("").map(Number);
  const ascending = digits.every((d, i) => i === 0 || d === digits[i - 1] + 1);
  const descending = digits.every((d, i) => i === 0 || d === digits[i - 1] - 1);
  return ascending || descending;
}

/**
 * A repeated pair, such as 1212 or 8989, a common pattern the rules above miss.
 */
function isRepeatedPair(pin: string): boolean {
  return pin.length === 4 && pin[0] === pin[2] && pin[1] === pin[3];
}

/*
 * PINs that look like years are not flagged. The weakness rules are advisory only; the one rule
 * that blocks is `CARD_PIN_MUST_DIFFER_MESSAGE`.
 */

/** A human-readable reason this PIN is weak, or null when it is fine. */
export function describePinWeakness(pin: string): string | null {
  if (!/^\d{4}$/.test(pin)) return null;

  if (isRepeated(pin)) {
    return "Four of the same digit is among the first PINs anyone would try. Consider a different one.";
  }
  if (isSequential(pin)) {
    return "Digits in a row are among the first PINs anyone would try. Consider a different one.";
  }
  if (isRepeatedPair(pin)) {
    return "A repeating pattern like this is easy to guess. Consider a different one.";
  }
  return null;
}

/** Whether the PIN is one of the patterns above. */
export function isWeakPin(pin: string): boolean {
  return describePinWeakness(pin) !== null;
}

/**
 * Why a card PIN must never equal the transaction PIN.
 *
 * The card PIN is typed into ATMs and POS terminals, so if it matched the transaction PIN a
 * skimmed card would expose the wallet. Shared copy so server and clients say the same thing.
 * Enforced on the server (`/api/cards/:cardId/pin/set`), which alone holds the PIN hash.
 */
export const CARD_PIN_MUST_DIFFER_MESSAGE =
  "Your card PIN must be different from your transaction PIN. " +
  "Your card PIN is typed into ATMs and shop terminals, so it must not also be the code that moves money out of your wallet.";

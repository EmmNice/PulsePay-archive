/**
 * What makes a four-digit PIN a bad choice — one copy, shared by everything.
 *
 * ## Why this is a shared package and not three files
 *
 * These rules lived only in `artifacts/pulsepay-mobile/lib/pinPolicy.ts`, and that
 * file's own comment explained the problem with leaving them there:
 *
 *   > Blocking would mean this client enforcing a rule neither the server nor the
 *   > web app has, so the same PIN could be set on the web and then be unchangeable
 *   > on Android — a worse outcome than a warning. If the rule is wanted, it belongs
 *   > in the api-server where both clients inherit it.
 *
 * That reasoning was right, so the rules have moved here: `api-server` enforces and
 * advises, and both clients warn with the SAME words before the customer submits.
 * A warning the server would not also give is a warning that teaches customers to
 * ignore warnings.
 *
 * Plain TypeScript with no dependencies, so the server, a Vite bundle and a Hermes
 * bundle can all use it.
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
 * A repeated pair, such as 1212 or 8989.
 *
 * Worth flagging separately because it is not caught by either rule above and is
 * one of the most commonly chosen "random-looking" patterns.
 */
function isRepeatedPair(pin: string): boolean {
  return pin.length === 4 && pin[0] === pin[2] && pin[1] === pin[3];
}

/*
 * ── THE BIRTH-YEAR WARNING IS REMOVED, ON INSTRUCTION ─────────────────────────
 *
 * It read: "This looks like a year. Birth years are easy to guess — consider a different PIN." The
 * owner's objection was that PulsePay should not be telling a customer their own choice of PIN is
 * wrong: "we don't have to decide that."
 *
 * Two things make that the right call rather than a concession:
 *
 *   • It was ADVISORY, never a block — so its only effect was to put a warning banner on the screen
 *     while somebody was trying to set a PIN. A warning nobody has to act on is pure friction, and it
 *     sat above the keypad on the card-PIN screen where the customer already had two explanatory
 *     panels to read.
 *   • It was BROAD. `n >= 1930 && n <= 2035` plus anything starting "19" flags 1900–2035, which is 136
 *     of the 10,000 possible PINs — including plenty a customer picked for reasons that have nothing
 *     to do with a birth year.
 *
 * The three rules that remain — four identical digits, digits in a row, a repeating pair — are the
 * patterns that genuinely top every guessing list, and they are still advisory too.
 *
 * The one rule that BLOCKS is unchanged and is not a strength rule at all: a card PIN may not equal the
 * transaction PIN. See `CARD_PIN_MUST_DIFFER_MESSAGE` for why that one is worth enforcing.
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
 * Exported as copy rather than inlined at the two places that need it, so the
 * server's refusal and the clients' warning say the same thing.
 *
 * This is not a strength rule, it is a blast-radius rule. The transaction PIN
 * authorises money leaving the wallet — transfers, card funding, withdrawals. The
 * card PIN gets typed into ATM keypads and handed to POS terminals in shops. Making
 * them the same means every terminal the customer ever taps has been given the
 * secret that moves their money, and a skimmer at a filling station becomes a
 * wallet compromise rather than a card compromise.
 *
 * Unlike the weakness checks above, this one BLOCKS, and it blocks on the server —
 * see `/api/cards/:cardId/pin/set`. It has to be server-side because the comparison
 * needs the stored transaction-PIN hash, which no client has or should have.
 */
export const CARD_PIN_MUST_DIFFER_MESSAGE =
  "Your card PIN must be different from your transaction PIN. " +
  "Your card PIN is typed into ATMs and shop terminals, so it must not also be the code that moves money out of your wallet.";

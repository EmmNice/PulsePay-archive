/**
 * Can this wallet cover this payment? Decided before the PIN keypad opens.
 *
 * ## The defect this closes
 *
 * The checkout sheet displayed the wallet balance next to the total and compared them
 * nowhere. A ₦20,750 DStv package against a ₦7,310 balance rendered "Confirm & Pay
 * ₦20,750.00" as an ordinary enabled button, opened the PIN keypad, took four digits and a
 * fingerprint, and only then let the server refuse it. The customer authorised a debit that
 * could not happen — and every one of those attempts is a PIN entry against their lockout
 * counter, a fraud-control event, and a failed transaction in their history.
 *
 * ## Why "unknown" is a distinct state and not `false`
 *
 * `sourceBalance` is optional and arrives from a query that can still be in flight or have
 * failed. Reading a missing balance as zero would block every payment on a slow network; the
 * screen would say "insufficient funds" to somebody with money in their wallet. So an unknown
 * balance NEVER blocks — the server is the authority on affordability, this check exists to
 * spare the customer a pointless PIN entry, and it can only do that when it actually knows
 * the number.
 *
 * That is the same shape as `useUtilityFee`'s null-versus-zero rule, and the reason is
 * identical: collapsing "I don't know" into a number invents a fact.
 *
 * ## Kobo, not naira
 *
 * Both figures are compared as integer kobo. `20750.5 > 20750.5` is a coin flip in binary
 * floating point once the values have been through a JSON `numeric` and a `parseFloat`, and
 * "you are ₦0.00 short" is the worst possible thing for this screen to say.
 *
 * Imports nothing — no `react-native`, no `@/` alias — so it is unit-testable in the plain
 * runner. See the note at the top of `lib/utilityFee.ts`.
 */

/** Naira → integer kobo. */
function toKobo(naira: number): number {
  return Math.round(naira * 100);
}

export type Affordability =
  /**
   * The balance is not known, so nothing is claimed and nothing is blocked. The server still
   * checks; this state means the client cannot help.
   */
  | { known: false; affordable: true; shortfall: 0 }
  | { known: true; affordable: true; shortfall: 0 }
  /** Short by `shortfall` naira, rounded to the kobo. */
  | { known: true; affordable: false; shortfall: number };

const UNKNOWN: Affordability = { known: false, affordable: true, shortfall: 0 };
const AFFORDABLE: Affordability = { known: true, affordable: true, shortfall: 0 };

/**
 * Compare what will be debited against what is available.
 *
 * `payable` must be the TOTAL — fee included. Passing the face value is how a screen ends up
 * approving a payment it cannot make: the ₦20,750 package with a ₦200 convenience fee needs
 * ₦20,950, and a customer holding exactly ₦20,800 is short even though the package "fits".
 */
export function checkAffordability(
  payable: number | null | undefined,
  balance: number | null | undefined,
): Affordability {
  // A balance we do not have is not a balance of zero.
  if (typeof balance !== 'number' || !Number.isFinite(balance)) return UNKNOWN;

  /*
   * An unstateable total cannot be checked either. This is reachable while a fee is still
   * loading, and blocking then would flash "insufficient funds" during a normal render.
   */
  if (typeof payable !== 'number' || !Number.isFinite(payable)) return UNKNOWN;

  // Nothing to cover. Not "affordable" as a judgement, just not short.
  if (payable <= 0) return AFFORDABLE;

  const payableKobo = toKobo(payable);
  const balanceKobo = toKobo(balance);
  if (balanceKobo >= payableKobo) return AFFORDABLE;

  return {
    known: true,
    affordable: false,
    // Back to naira from the integer difference, so the figure shown is exact.
    shortfall: (payableKobo - balanceKobo) / 100,
  };
}

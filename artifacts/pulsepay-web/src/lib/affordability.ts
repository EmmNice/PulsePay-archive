/**
 * Can this wallet cover this payment? Decided before the PIN is asked for.
 *
 * A port of `pulsepay-mobile/lib/affordability.ts`. The two must agree, because the same
 * customer can be refused on one platform and allowed on the other for the same purchase, and
 * whichever one lets them through is the one that spends a PIN attempt on a debit that cannot
 * complete.
 *
 * ## What web was doing instead
 *
 * Six pages each reimplemented this inline, in naira floats, and against the wrong figure:
 *
 *     const insufficient = chosenPlan ? chosenPlan.amount > balance : false;   // CableTV.tsx
 *
 * Two defects in one line.
 *
 * **It compares the PACKAGE PRICE, not the payable.** The server adds a per-biller convenience
 * fee on top — `computeUtilityConvenienceFee` in the cable and electricity routes. So a ₦20,750
 * package with a ₦200 fee needs ₦20,950, and a customer holding exactly ₦20,800 passed this
 * check and was then refused by the ledger. Web never displayed the fee either (see
 * `useUtilityFee`), so from the customer's side ₦20,750 simply failed against a ₦20,800 balance
 * with no explanation available anywhere on the screen.
 *
 * **A missing balance reads as zero.** `parseFloat(wallet?.balance ?? "0")` yields `0` while the
 * wallet query is in flight or has failed, and `0 > 0` is false — so the check silently passes
 * rather than blocking, which is the safe direction by luck rather than design. The inverse
 * mistake is the dangerous one and is easy to introduce: any page that instead wrote
 * `balance < amount` would refuse every purchase from a funded wallet on a slow connection.
 * Making "unknown" an explicit third state removes the coin flip.
 *
 * ## Kobo, not naira
 *
 * Both figures are compared as integer kobo. `20750.5 > 20750.5` is a coin flip in binary
 * floating point once the values have been through a JSON `numeric` and a `parseFloat`, and
 * "you are ₦0.00 short" is the worst possible thing for a checkout to say.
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
 * approving a payment it cannot make.
 *
 * Accepts the string form too, because `/api/wallet` serialises `balance` from a Postgres
 * `numeric` and it arrives as `"19000.00"`.
 */
export function checkAffordability(
  payable: number | string | null | undefined,
  balance: number | string | null | undefined,
): Affordability {
  const parsedBalance = coerce(balance);
  const parsedPayable = coerce(payable);

  // A balance we do not have is not a balance of zero.
  if (parsedBalance === null) return UNKNOWN;

  /*
   * An unstateable total cannot be checked either. Reachable while a fee is still loading, and
   * blocking then would flash "insufficient balance" during a normal render.
   */
  if (parsedPayable === null) return UNKNOWN;

  // Nothing to cover. Not "affordable" as a judgement, just not short.
  if (parsedPayable <= 0) return AFFORDABLE;

  const payableKobo = toKobo(parsedPayable);
  const balanceKobo = toKobo(parsedBalance);
  if (balanceKobo >= payableKobo) return AFFORDABLE;

  return {
    known: true,
    affordable: false,
    // Back to naira from the integer difference, so the figure shown is exact.
    shortfall: (payableKobo - balanceKobo) / 100,
  };
}

/** A finite number, or null. Never a fabricated zero — that is the whole point. */
function coerce(value: number | string | null | undefined): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

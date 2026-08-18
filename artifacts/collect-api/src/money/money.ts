/**
 * Exact money arithmetic.
 *
 * FINANCIAL PRECISION RULE
 * ------------------------
 * Every amount is an INTEGER number of minor units, paired with its currency.
 * ₦50.00 is `{ minor: 5000, currency: "NGN" }`. There is no floating point
 * anywhere in this module, and `parseFloat` is never used.
 *
 * Two properties are carried over from the consumer platform's proven kobo
 * module, because both were learned from real defects:
 *
 *   1. Decimal strings are parsed digit by digit, never via `parseFloat`.
 *      `parseFloat("0.07") * 100` is 7.000000000000001, and rounding that
 *      later hides the error rather than removing it.
 *   2. Every amount is asserted to be a safe integer on construction. A
 *      fractional minor unit is always a caller defect — there is no such
 *      thing as half a kobo — so it fails loudly at the point of creation
 *      rather than drifting through a dozen operations first.
 *
 * WHAT THIS MODULE ADDS over that one: the currency travels with the amount.
 * Adding NGN to USD is a type-level and runtime error rather than a silently
 * wrong number. That is the single biggest source of bugs in a multi-currency
 * ledger, and prompt §9 requires currency to be stored explicitly alongside
 * every monetary value.
 *
 * WHY NOT SHARED WITH `api-server/src/money.ts`: that module is NGN/kobo
 * specific and lives in a package that must not be modified while the mobile
 * PR is open. Convergence into one shared package is a tracked refactor, noted
 * in IMPLEMENTATION-STATUS.md. The behaviour is intentionally compatible.
 */

import {
  AmountParseError,
  AmountRangeError,
  CurrencyMismatchError,
} from "./errors.js";
import {
  type CurrencyCode,
  currency,
  exponentOf,
  minorUnitsPerMajor,
} from "./currency.js";

/**
 * An exact monetary amount.
 *
 * `minor` is an integer count of the currency's smallest unit. Readonly so an
 * amount cannot be mutated in place — every operation returns a new value,
 * which is what makes ledger entries safe to hold references to.
 */
export interface Money {
  readonly minor: number;
  readonly currency: CurrencyCode;
}

/**
 * Upper bound on any single amount.
 *
 * Postgres stores these as BIGINT, which is far wider, but JavaScript integers
 * are only exact to 2^53-1. That is ~₦90 trillion in kobo, which is orders of
 * magnitude above any real transaction, so the limit costs nothing and turns a
 * silent precision loss into an immediate error.
 */
export const MAX_SAFE_MINOR = Number.MAX_SAFE_INTEGER;
export const MIN_SAFE_MINOR = Number.MIN_SAFE_INTEGER;

function assertSafeMinor(minor: number, context: string): void {
  if (!Number.isFinite(minor)) {
    throw new AmountRangeError(`${context}: amount is not finite (${minor}).`);
  }
  if (!Number.isInteger(minor)) {
    // A fractional minor unit means the caller did float arithmetic somewhere
    // upstream. Rounding here would bury the defect.
    throw new AmountRangeError(
      `${context}: amount ${minor} is not an integer number of minor units. ` +
        `Fractional minor units indicate floating-point arithmetic upstream.`,
    );
  }
  if (minor > MAX_SAFE_MINOR || minor < MIN_SAFE_MINOR) {
    throw new AmountRangeError(
      `${context}: amount ${minor} is outside the exactly-representable range.`,
    );
  }
}

// ---------------------------------------------------------------------------
// Construction
// ---------------------------------------------------------------------------

/** Build an amount from an integer count of minor units. */
export function fromMinor(minor: number, code: CurrencyCode): Money {
  assertSafeMinor(minor, `fromMinor(${code})`);
  return Object.freeze({ minor, currency: code });
}

export function zero(code: CurrencyCode): Money {
  return fromMinor(0, code);
}

/**
 * Parse an exact decimal string, e.g. "1234.56" for NGN.
 *
 * Accepts an optional leading `-`, digits, and at most `exponent` decimal
 * places. Rejects everything else — scientific notation, thousands
 * separators, whitespace padding, a bare `.`, a leading `+`, and any value
 * with more precision than the currency has. Rejecting excess precision is
 * deliberate: silently truncating "10.999" to ₦10.99 loses a kobo of someone's
 * money, and silently rounding it up invents one.
 */
export function fromDecimalString(value: string, code: CurrencyCode): Money {
  if (typeof value !== "string") {
    throw new AmountParseError(`Expected a string amount, received ${typeof value}.`);
  }
  const exponent = exponentOf(code);
  const pattern = exponent > 0
    ? new RegExp(`^(-?)(\\d+)(?:\\.(\\d{1,${exponent}}))?$`)
    : /^(-?)(\d+)$/;

  const match = pattern.exec(value);
  if (!match) {
    throw new AmountParseError(
      `"${value}" is not a valid ${code} amount. Expected digits with at most ` +
        `${exponent} decimal place(s), e.g. "1234.${"0".repeat(exponent)}".`,
    );
  }

  const [, sign, whole, fraction = ""] = match;
  // Right-pad the fraction so "1.5" and "1.50" both mean 150 kobo.
  const paddedFraction = fraction.padEnd(exponent, "0");
  // String concatenation, not multiplication: no float ever touches this.
  const digits = `${whole}${paddedFraction}`;
  const minor = Number(digits);
  assertSafeMinor(minor, `fromDecimalString("${value}", ${code})`);
  return fromMinor(sign === "-" ? -minor : minor, code);
}

/**
 * Parse a decimal string, returning null instead of throwing.
 *
 * For reconciliation and reporting paths that read provider data of unknown
 * quality, where one unparseable row must not abort a whole batch.
 */
export function tryFromDecimalString(value: unknown, code: CurrencyCode): Money | null {
  if (typeof value !== "string") return null;
  try {
    return fromDecimalString(value, code);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/**
 * Exact decimal string, suitable for a NUMERIC column or an API response.
 *
 * Built by string surgery rather than division, so no float is involved.
 */
export function toDecimalString(amount: Money): string {
  const exponent = exponentOf(amount.currency);
  const negative = amount.minor < 0;
  const digits = Math.abs(amount.minor).toString().padStart(exponent + 1, "0");
  const whole = digits.slice(0, digits.length - exponent);
  const fraction = exponent > 0 ? `.${digits.slice(digits.length - exponent)}` : "";
  return `${negative ? "-" : ""}${whole}${fraction}`;
}

/** Human-facing string with symbol and thousands separators, e.g. "₦1,234.56". */
export function format(amount: Money): string {
  const def = currency(amount.currency);
  const decimal = toDecimalString(amount);
  const negative = decimal.startsWith("-");
  const unsigned = negative ? decimal.slice(1) : decimal;
  const [whole, fraction] = unsigned.split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${negative ? "-" : ""}${def.symbol}${grouped}${fraction ? `.${fraction}` : ""}`;
}

// ---------------------------------------------------------------------------
// Guards
// ---------------------------------------------------------------------------

export function assertSameCurrency(a: Money, b: Money, operation: string): void {
  if (a.currency !== b.currency) {
    throw new CurrencyMismatchError(a.currency, b.currency, operation);
  }
}

// ---------------------------------------------------------------------------
// Arithmetic
// ---------------------------------------------------------------------------

export function add(a: Money, b: Money): Money {
  assertSameCurrency(a, b, "add");
  return fromMinor(a.minor + b.minor, a.currency);
}

export function subtract(a: Money, b: Money): Money {
  assertSameCurrency(a, b, "subtract");
  return fromMinor(a.minor - b.minor, a.currency);
}

export function negate(amount: Money): Money {
  return fromMinor(-amount.minor, amount.currency);
}

export function absolute(amount: Money): Money {
  return fromMinor(Math.abs(amount.minor), amount.currency);
}

/**
 * Sum a list.
 *
 * The currency is required rather than inferred from the first element, so an
 * empty list still produces a correctly-denominated zero instead of throwing
 * or guessing. Every element's currency is checked.
 */
export function sum(code: CurrencyCode, amounts: readonly Money[]): Money {
  let total = 0;
  for (const amount of amounts) {
    if (amount.currency !== code) {
      throw new CurrencyMismatchError(code, amount.currency, "sum");
    }
    total += amount.minor;
  }
  return fromMinor(total, code);
}

/** Multiply by a whole number, e.g. a quantity. */
export function multiplyByInteger(amount: Money, factor: number): Money {
  if (!Number.isInteger(factor)) {
    throw new AmountRangeError(`multiplyByInteger requires an integer factor, received ${factor}.`);
  }
  // BigInt for the intermediate so a large amount times a large factor is
  // detected as out of range rather than silently losing precision first.
  const product = BigInt(amount.minor) * BigInt(factor);
  if (product > BigInt(MAX_SAFE_MINOR) || product < BigInt(MIN_SAFE_MINOR)) {
    throw new AmountRangeError(
      `multiplyByInteger overflowed: ${amount.minor} × ${factor}.`,
    );
  }
  return fromMinor(Number(product), amount.currency);
}

/**
 * Integer division with half-up rounding, in one place.
 *
 * Every rounding decision in this module funnels through here so there is a
 * single definition of "round half up" to reason about and test, rather than
 * `Math.round` scattered across fee code where its half-to-even-on-negatives
 * behaviour would be a surprise.
 */
function divideRoundHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (denominator === 0n) throw new AmountRangeError("Division by zero.");
  const negative = numerator < 0n !== denominator < 0n;
  const n = numerator < 0n ? -numerator : numerator;
  const d = denominator < 0n ? -denominator : denominator;
  // Add half the denominator before truncating: that is half-up on magnitude.
  const quotient = (n * 2n + d) / (d * 2n);
  return negative ? -quotient : quotient;
}

/** One hundredth of a percent. 1% is 100 bp; 7.5% is 750 bp. */
export const BASIS_POINTS_PER_UNIT = 10_000;

/**
 * Apply a rate expressed in basis points, rounded half up.
 *
 * Rates are integers in basis points rather than decimal fractions, because a
 * fee of "1.4%" as the float 0.014 cannot be represented exactly and drifts
 * once multiplied by a large amount. 0.01% granularity covers every provider
 * and platform fee we have seen, including 7.5% VAT and percentage splits.
 */
export function applyRate(amount: Money, basisPoints: number): Money {
  if (!Number.isInteger(basisPoints)) {
    throw new AmountRangeError(
      `Rate must be an integer number of basis points, received ${basisPoints}. ` +
        `1% is 100 basis points.`,
    );
  }
  const result = divideRoundHalfUp(
    BigInt(amount.minor) * BigInt(basisPoints),
    BigInt(BASIS_POINTS_PER_UNIT),
  );
  return fromMinor(Number(result), amount.currency);
}

/**
 * Parse a percentage string such as "1.4" or "7.5" into basis points.
 *
 * For loading fee configuration, which humans write as percentages. Rejects
 * more than two decimal places, since that is below basis-point granularity
 * and silently discarding it would make configuration lie about itself.
 */
export function parsePercentageToBasisPoints(value: string): number {
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(value);
  if (!match) {
    throw new AmountParseError(
      `"${value}" is not a valid percentage. Expected up to 2 decimal places, e.g. "1.4".`,
    );
  }
  const [, sign, whole, fraction = ""] = match;
  const basisPoints = Number(`${whole}${fraction.padEnd(2, "0")}`);
  return sign === "-" ? -basisPoints : basisPoints;
}

/**
 * Split an amount across integer weights without losing or inventing a minor unit.
 *
 * Uses the largest-remainder method: every part gets the floor of its exact
 * share, then the leftover minor units go one each to the parts with the
 * largest discarded fraction, ties broken by position.
 *
 * The guarantee that matters: `sum(allocate(m, w)) === m`, exactly, always.
 * Naively rounding each share independently does not have that property, and
 * the resulting one-kobo gaps are precisely what makes a ledger fail to
 * balance and a reconciliation report impossible to trust.
 */
export function allocate(amount: Money, weights: readonly number[]): Money[] {
  if (weights.length === 0) {
    throw new AmountRangeError("allocate requires at least one weight.");
  }
  if (weights.some((w) => !Number.isInteger(w) || w < 0)) {
    throw new AmountRangeError("allocate weights must be non-negative integers.");
  }
  const totalWeight = weights.reduce((a, b) => a + b, 0);
  if (totalWeight === 0) {
    throw new AmountRangeError("allocate requires the weights to sum to more than zero.");
  }

  // Allocate on magnitude, then restore the sign, so a reversal splits the
  // same way its original credit did.
  const negative = amount.minor < 0;
  const total = BigInt(Math.abs(amount.minor));
  const weightSum = BigInt(totalWeight);

  const bases: bigint[] = [];
  const remainders: { index: number; remainder: bigint }[] = [];
  let distributed = 0n;

  weights.forEach((weight, index) => {
    const exact = total * BigInt(weight);
    const base = exact / weightSum;
    bases.push(base);
    remainders.push({ index, remainder: exact % weightSum });
    distributed += base;
  });

  let leftover = total - distributed;
  // Largest remainder first; stable on ties so the result is deterministic.
  remainders.sort((a, b) =>
    a.remainder === b.remainder ? a.index - b.index : b.remainder > a.remainder ? 1 : -1,
  );
  for (const entry of remainders) {
    if (leftover <= 0n) break;
    bases[entry.index] += 1n;
    leftover -= 1n;
  }

  return bases.map((base) =>
    fromMinor(Number(negative ? -base : base), amount.currency),
  );
}

// ---------------------------------------------------------------------------
// Comparison
// ---------------------------------------------------------------------------

/** -1, 0 or 1. Throws on a currency mismatch rather than ordering nonsense. */
export function compare(a: Money, b: Money): -1 | 0 | 1 {
  assertSameCurrency(a, b, "compare");
  if (a.minor < b.minor) return -1;
  if (a.minor > b.minor) return 1;
  return 0;
}

export function equals(a: Money, b: Money): boolean {
  return a.currency === b.currency && a.minor === b.minor;
}

export function greaterThan(a: Money, b: Money): boolean {
  return compare(a, b) === 1;
}

export function greaterThanOrEqual(a: Money, b: Money): boolean {
  return compare(a, b) >= 0;
}

export function lessThan(a: Money, b: Money): boolean {
  return compare(a, b) === -1;
}

export function lessThanOrEqual(a: Money, b: Money): boolean {
  return compare(a, b) <= 0;
}

export function isZero(amount: Money): boolean {
  return amount.minor === 0;
}

export function isPositive(amount: Money): boolean {
  return amount.minor > 0;
}

export function isNegative(amount: Money): boolean {
  return amount.minor < 0;
}

export function min(a: Money, b: Money): Money {
  return compare(a, b) <= 0 ? a : b;
}

export function max(a: Money, b: Money): Money {
  return compare(a, b) >= 0 ? a : b;
}

export function clamp(amount: Money, lower: Money, upper: Money): Money {
  assertSameCurrency(amount, lower, "clamp");
  assertSameCurrency(amount, upper, "clamp");
  if (greaterThan(lower, upper)) {
    throw new AmountRangeError("clamp lower bound is greater than its upper bound.");
  }
  return min(max(amount, lower), upper);
}

// ---------------------------------------------------------------------------
// Persistence helpers
// ---------------------------------------------------------------------------

/**
 * Read an amount back from the database.
 *
 * Postgres BIGINT arrives as either a number or a string depending on driver
 * configuration and magnitude, so both are handled explicitly rather than
 * assumed. A string is parsed as an integer, never as a decimal, because the
 * column already holds minor units.
 */
export function fromStoredMinor(value: string | number | bigint, code: CurrencyCode): Money {
  if (typeof value === "bigint") {
    if (value > BigInt(MAX_SAFE_MINOR) || value < BigInt(MIN_SAFE_MINOR)) {
      throw new AmountRangeError(`Stored amount ${value} exceeds the exact JavaScript range.`);
    }
    return fromMinor(Number(value), code);
  }
  if (typeof value === "number") return fromMinor(value, code);
  if (!/^-?\d+$/.test(value)) {
    throw new AmountParseError(
      `Stored minor-unit value "${value}" is not an integer. Minor-unit columns ` +
        `must never contain a decimal point.`,
    );
  }
  return fromMinor(Number(value), code);
}

/** Write an amount to a BIGINT minor-unit column. */
export function toStoredMinor(amount: Money): number {
  return amount.minor;
}

/**
 * Convert to a major-unit float. DISPLAY AND EXTERNAL SERIALISATION ONLY.
 *
 * Never feed the result back into arithmetic — that is how float drift
 * re-enters a system that had eliminated it.
 */
export function toMajorUnitNumber(amount: Money): number {
  return amount.minor / minorUnitsPerMajor(amount.currency);
}

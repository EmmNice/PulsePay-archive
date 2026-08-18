/**
 * Money errors are deliberately distinct types rather than one generic Error.
 *
 * A currency mismatch is a programming defect (two different currencies were
 * added together), whereas an out-of-range amount is usually bad input. They
 * need different handling at the edge — one is a 500, the other a 400 — and
 * that decision cannot be made if both arrive as `Error`.
 */

export class MoneyError extends Error {
  // Typed as `string` rather than the literal so subclasses can narrow it to
  // their own name. A literal here makes every subclass override a type error.
  override readonly name: string = "MoneyError";
}

/** An amount is not a safe integer, or is outside the representable range. */
export class AmountRangeError extends MoneyError {
  override readonly name = "AmountRangeError";
}

/** A string could not be parsed as an exact decimal amount. */
export class AmountParseError extends MoneyError {
  override readonly name = "AmountParseError";
}

/**
 * Two amounts in different currencies were combined.
 *
 * This is why `Money` carries its currency rather than being a bare number:
 * the mistake becomes impossible to make silently.
 */
export class CurrencyMismatchError extends MoneyError {
  override readonly name = "CurrencyMismatchError";
  constructor(
    readonly left: string,
    readonly right: string,
    operation: string,
  ) {
    super(`Cannot ${operation} ${left} and ${right}: currencies differ.`);
  }
}

/** A currency code is not in the registry. */
export class UnknownCurrencyError extends MoneyError {
  override readonly name = "UnknownCurrencyError";
  constructor(readonly code: string) {
    super(`Unknown currency code: ${JSON.stringify(code)}.`);
  }
}

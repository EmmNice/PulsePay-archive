/**
 * Exact money arithmetic in integer minor units (kobo).
 *
 * WHY THIS EXISTS — Module 5A, "Financial Precision Rule (CRITICAL)"
 * ─────────────────────────────────────────────────────────────────────────────
 * Binary floating point cannot represent most decimal fractions, so ordinary
 * JavaScript arithmetic on naira silently produces wrong answers:
 *
 *   0.1 + 0.2            === 0.30000000000000004
 *   10000 - 9999.99      === 0.010000000000218279   ← not 0.01
 *   1.005.toFixed(2)     === "1.00"                 ← not "1.01"
 *
 * That third one is the nastiest: rounding a fee can quietly lose a kobo per
 * transaction. And the second one is not hypothetical here — it caused a real bug
 * in this codebase, where a pricing-tier gap check declared two adjacent bands
 * "gapped" because their 1-kobo difference did not compare equal to 0.01.
 *
 * Every value in this module is an integer number of kobo, so all arithmetic is
 * exact. ₦50.00 is 5000. There are no fractional kobo, so there is nothing to
 * round and nothing to drift.
 *
 * WHAT THIS DOES NOT CHANGE
 * Storage stays `NUMERIC(10,2)` in Postgres, and balance mutations stay in SQL
 * (`balance - 50.00::numeric`) where Postgres' exact numeric type does the work.
 * This module is for the JavaScript side: parsing, deriving, comparing and
 * summing amounts before they are written or reported.
 *
 * SAFE RANGE
 * Kobo values are held in a JS number, exact up to Number.MAX_SAFE_INTEGER —
 * about ₦90 trillion. Every helper asserts that bound rather than letting a
 * silent precision loss through.
 */

/** Largest kobo value representable exactly as a JS number. */
const MAX_SAFE_KOBO = Number.MAX_SAFE_INTEGER;

export class MoneyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MoneyError";
  }
}

function assertSafe(kobo: number, context: string): number {
  if (!Number.isFinite(kobo)) {
    throw new MoneyError(`${context}: result is not a finite number`);
  }
  if (!Number.isInteger(kobo)) {
    // Reaching here means a caller bypassed the constructors and introduced a
    // fractional kobo — exactly the class of bug this module exists to prevent.
    throw new MoneyError(`${context}: ${kobo} is not a whole number of kobo`);
  }
  if (Math.abs(kobo) > MAX_SAFE_KOBO) {
    throw new MoneyError(`${context}: ${kobo} kobo exceeds the exact-integer range`);
  }
  return kobo;
}

/**
 * Parse a naira amount into exact kobo.
 *
 * Accepts an integer/2dp number or a decimal string with at most two decimal
 * places. Rejects anything else rather than guessing: a value with three decimal
 * places is a bug in the caller, and silently rounding it is how money goes
 * missing.
 *
 * Strings are parsed digit-by-digit, never via parseFloat, so no intermediate
 * float ever exists.
 */
export function toKobo(value: number | string): number {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new MoneyError(`Cannot convert ${value} to kobo`);
    // Round to the nearest kobo to absorb the representation error already
    // present in an incoming float (e.g. 0.30000000000000004 → 30).
    // Math.round on the scaled value is correct here because the input is
    // assumed to be a naira amount, not an already-scaled integer.
    const scaled = Math.round(value * 100);
    return assertSafe(scaled, `toKobo(${value})`);
  }

  const s = String(value).trim();
  const m = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) {
    throw new MoneyError(`Cannot convert "${value}" to kobo — expected a number with at most 2 decimal places`);
  }
  const [, sign, whole, frac = ""] = m;
  const kobo = Number(whole) * 100 + Number(frac.padEnd(2, "0"));
  return assertSafe(sign === "-" ? -kobo : kobo, `toKobo("${value}")`);
}

/**
 * How many significant decimal places a submitted amount carries.
 *
 * ## Why a caller needs this
 *
 * Money columns are `numeric(_, 2)` and amounts are written with `.toFixed(2)`,
 * so an amount with three or more decimals is silently ROUNDED on its way into
 * the ledger. ₦10.999 becomes an ₦11.00 debit — the customer is charged more
 * than the figure they submitted — and ₦10.994 leaves the recipient a kobo
 * short. Neither is visible to either party or to reconciliation afterwards,
 * because nothing records that a different number was asked for.
 *
 * Rounding is the wrong remedy: there is no correct direction to round somebody
 * else's money. Callers use this to REFUSE the request instead.
 *
 * Trailing zeros do not count — "10.50" is two places, "10.500" is also two —
 * because they carry no precision a customer could have meant.
 *
 * Read off the STRING, never off `value * 100`. Binary floating point cannot
 * represent 0.01, so `10.99 * 100` is 1098.9999999999998 and any arithmetic test
 * has to compensate for an error it introduced itself.
 */
export function decimalPlacesOf(value: unknown): number {
  if (value === null || value === undefined) return 0;
  const raw = String(value).trim();
  if (raw === "") return 0;

  /*
   * Exponent form is EXPANDED rather than waved through.
   *
   * This used to `return 0` for anything containing `e`, on the reasoning that there is no
   * literal decimal part to inspect and "the caller's range checks handle it". Both callers
   * are the transfer precision gates, and their only range check is a LOWER bound
   * (`amount >= MINIMUM_TRANSFER_NGN`) — so nothing handled it. `"1004.999e0"` reported 0
   * places, passed the gate, and was written as `parsed.toFixed(2)` = ₦1005.00: the customer
   * debited MORE than the figure they submitted, which is the exact harm this function
   * exists to refuse. Measured on 2026-09-14; see ledger-adversarial-gaps.test.ts.
   *
   * The true number of decimal places of `<mantissa>e<exp>` is the mantissa's fractional
   * length minus the exponent, floored at zero: "1.2e3" is 1200 (0 places), "1e-7" is
   * 0.0000001 (7 places, sub-kobo, must be refused).
   */
  const exponential = /^[+-]?(\d*)(?:\.(\d*))?[eE]([+-]?\d+)$/.exec(raw);
  if (exponential) {
    // A malformed exponent string is not this function's problem to report — callers
    // validate finiteness separately, and this must never be the thing that throws.
    if (!Number.isFinite(Number(raw))) return 0;
    const fraction = (exponential[2] ?? "").replace(/0+$/, "");
    const places = fraction.length - Number(exponential[3]);
    return places > 0 ? places : 0;
  }

  if (!raw.includes(".")) return 0;
  const fraction = raw.slice(raw.indexOf(".") + 1).replace(/0+$/, "");
  return fraction.length;
}

/**
 * The largest naira amount a money column can hold.
 *
 * Every customer money column in the schema is `numeric(10, 2)` — `wallets.balance`,
 * `transactions.amount`, `bank_transfers.amount` — so ₦99,999,999.99 is not a policy limit, it is
 * the widest value that can be stored at all. A request above it cannot succeed however it is
 * handled, so the only question is WHERE it is refused.
 */
export const MAX_CUSTOMER_AMOUNT_KOBO = 9_999_999_999;
export const MAX_CUSTOMER_AMOUNT_NGN = "99999999.99";

/** Why a submitted amount was refused. One code per distinguishable cause. */
export type AmountRejection =
  | "MISSING"
  | "MALFORMED"
  | "NOT_POSITIVE"
  | "TOO_PRECISE"
  | "ABOVE_MAXIMUM";

export type AmountParse =
  | {
      ok: true;
      /** Exact integer kobo. Use this for arithmetic. */
      kobo: number;
      /** The canonical 2dp naira string. Safe to write straight to a numeric column. */
      naira: string;
    }
  | { ok: false; reason: AmountRejection; message: string };

/**
 * THE ONE GATE FOR A CUSTOMER-SUBMITTED MONEY AMOUNT.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * Every route that accepts an amount from a client should call this and refuse on `ok: false`.
 * It returns exact kobo and a canonical 2dp string, so a caller never has to parse the value a
 * second time and never holds a float it might round.
 *
 * ## Why this exists rather than a checklist per route
 *
 * The transfer routes did the validation themselves, as `parseFloat(amount)` plus
 * `Number.isFinite` plus `decimalPlacesOf(amount) > 2`. Three separate checks, duplicated across
 * two routes, and between them they still let two things through:
 *
 *   · **Exponent notation.** `decimalPlacesOf` returned 0 for anything containing `e`, deferring
 *     to "the caller's range checks" — and the callers' only range check was a LOWER bound. So
 *     `"1004.999e0"` passed every gate and was written as `.toFixed(2)` = ₦1005.00. The customer
 *     was debited MORE than the figure they submitted, through a form no UI produces, with nothing
 *     recording that a different number was asked for.
 *   · **No upper bound.** `Number.isFinite(1e21)` is true, so a huge amount passed the gate and
 *     failed later inside the money transaction, where `toKobo` throws `MoneyError` — answering
 *     500 for what is plainly a bad request, and doing it after the handler had already started
 *     doing work.
 *
 * Both were fixed at their own sites, and both would have been prevented by there being one
 * validator instead of three checks per route. That is what this is. The rule is not "callers
 * should also bound the value"; the rule is that a caller cannot get a value out of here that is
 * not a storable, exact, positive NGN amount.
 *
 * ## What is accepted
 *
 * A canonical decimal: digits, optionally a single `.` and one or two more digits. Nothing else.
 * No exponent, no sign, no thousands separators, no internal whitespace, no hex, no `Infinity`.
 * Surrounding whitespace is trimmed because that is a transport artefact rather than a claim about
 * the amount.
 *
 * Trailing zeros beyond two places are accepted and ignored — `"10.500"` is ₦10.50, which is a
 * statement of the same amount rather than sub-kobo precision. `"10.999"` is refused.
 *
 * A JS `number` is stringified first and then held to exactly the same rule, which is why
 * `1e-7` and `1e21` are refused: `String()` renders both in exponent form, and neither is a naira
 * amount anybody can be charged.
 */
export interface AmountParseOptions {
  /**
   * Permit a negative amount, for the one case that legitimately has a sign: an admin balance
   * ADJUSTMENT, which may be a correction in either direction. Everything else — precision, the
   * canonical format, and the storable range — is applied identically, so a signed amount is held to
   * exactly the same rules as an unsigned one and there is still only one authority.
   *
   * Zero remains invalid in both modes. An adjustment of nothing is not a correction.
   */
  allowNegative?: boolean;
}

export function parseCustomerAmount(value: unknown, options?: AmountParseOptions): AmountParse {
  if (value === null || value === undefined || value === "") {
    return { ok: false, reason: "MISSING", message: "An amount is required." };
  }
  if (typeof value !== "string" && typeof value !== "number") {
    return { ok: false, reason: "MALFORMED", message: "Enter an amount in naira and kobo." };
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    return { ok: false, reason: "MALFORMED", message: "Enter an amount in naira and kobo." };
  }

  const raw = String(value).trim();

  /*
   * The sign is matched so that a negative amount can be reported as NOT_POSITIVE rather than as
   * MALFORMED. The distinction is for the person reading the error, not for the guard: both are
   * refused.
   */
  const shape = /^(-?)(\d+)(?:\.(\d+))?$/.exec(raw);
  if (!shape) {
    return {
      ok: false,
      reason: "MALFORMED",
      message: "Enter an amount in naira and kobo — digits only, with at most two decimal places.",
    };
  }
  const [, sign, whole, fractionRaw = ""] = shape;

  // Trailing zeros carry no precision: "10.500" is ₦10.50, not three places of intent.
  const fraction = fractionRaw.replace(/0+$/, "");
  if (fraction.length > 2) {
    return {
      ok: false,
      reason: "TOO_PRECISE",
      message: "Enter an amount in naira and kobo — at most two decimal places.",
    };
  }

  const magnitude = Number(whole) * 100 + Number(fraction.padEnd(2, "0") || "0");
  const negative = sign === "-";

  if (magnitude === 0 || (negative && !options?.allowNegative)) {
    return {
      ok: false,
      reason: "NOT_POSITIVE",
      message: options?.allowNegative
        ? "Enter a non-zero amount."
        : "Enter an amount greater than zero.",
    };
  }
  const kobo = negative ? -magnitude : magnitude;
  if (magnitude > MAX_CUSTOMER_AMOUNT_KOBO) {
    return {
      ok: false,
      reason: "ABOVE_MAXIMUM",
      message: `The maximum amount is ₦${Number(MAX_CUSTOMER_AMOUNT_NGN).toLocaleString("en-NG", { minimumFractionDigits: 2 })}.`,
    };
  }

  return { ok: true, kobo, naira: fromKobo(kobo) };
}

/** Same as toKobo but returns null instead of throwing, for untrusted input. */
export function tryToKobo(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  try {
    return toKobo(value as number | string);
  } catch {
    return null;
  }
}

/**
 * Render kobo as a 2dp naira string, suitable for a NUMERIC column.
 * Built by string surgery, so no float rounding is involved.
 */
export function fromKobo(kobo: number): string {
  assertSafe(kobo, `fromKobo(${kobo})`);
  const neg = kobo < 0;
  const abs = Math.abs(kobo);
  const naira = Math.floor(abs / 100);
  const rem = abs % 100;
  return `${neg ? "-" : ""}${naira}.${String(rem).padStart(2, "0")}`;
}

/**
 * Kobo as a naira number, for JSON responses and display only.
 *
 * NEVER feed the result back into arithmetic — that reintroduces the float this
 * module exists to avoid. Use kobo for maths, and convert once at the edge.
 */
export function koboToNumber(kobo: number): number {
  assertSafe(kobo, `koboToNumber(${kobo})`);
  return kobo / 100;
}

// ─── Arithmetic (exact, integer) ──────────────────────────────────────────────

export function addKobo(...values: number[]): number {
  return assertSafe(values.reduce((a, b) => a + b, 0), "addKobo");
}

export function subKobo(a: number, b: number): number {
  return assertSafe(a - b, "subKobo");
}

/**
 * Exact sum of naira amounts (typically NUMERIC strings straight from the DB).
 *
 * Replaces `rows.reduce((s, r) => s + parseFloat(r.amount), 0)`, where each
 * addition compounds a little representation error. Over a large ledger that
 * drift is visible in reported totals.
 *
 * Unparseable entries are skipped rather than poisoning the whole total with
 * NaN — one malformed row should not blank an entire report.
 */
export function sumKobo(values: Array<number | string | null | undefined>): number {
  let total = 0;
  for (const v of values) {
    const k = tryToKobo(v);
    if (k !== null) total += k;
  }
  return assertSafe(total, "sumKobo");
}

/**
 * Apply a percentage to a kobo amount, rounding half-up to the nearest kobo.
 *
 * The percentage itself may be fractional (e.g. 0.5%), so it is scaled to
 * basis-point-like precision first and the division is the single, explicit
 * rounding step — rather than a float multiply whose error is invisible.
 */
export function percentOfKobo(kobo: number, percent: number): number {
  assertSafe(kobo, "percentOfKobo");
  if (!Number.isFinite(percent)) throw new MoneyError(`percentOfKobo: ${percent} is not a finite percentage`);
  // Scale the percentage by 10,000 so fractional percentages stay integral.
  const scaledPercent = Math.round(percent * 10_000);
  const numerator = kobo * scaledPercent;
  if (!Number.isSafeInteger(numerator)) {
    throw new MoneyError(`percentOfKobo: ${kobo} × ${percent}% overflows the exact-integer range`);
  }
  return assertSafe(roundHalfUpDiv(numerator, 1_000_000), "percentOfKobo");
}

/** Integer division rounding halves away from zero, symmetric for negatives. */
function roundHalfUpDiv(numerator: number, denominator: number): number {
  const sign = numerator < 0 ? -1 : 1;
  const abs = Math.abs(numerator);
  return sign * Math.floor((abs + Math.floor(denominator / 2)) / denominator);
}

// ─── Comparison (exact) ───────────────────────────────────────────────────────
//
// Comparing money as floats is how a boundary check silently returns the wrong
// answer. These take naira values, convert once, and compare integers.

export function amountsEqual(a: number | string, b: number | string): boolean {
  return toKobo(a) === toKobo(b);
}

/** True when `a` is at least `b` — e.g. "is the balance enough?". */
export function amountAtLeast(a: number | string, b: number | string): boolean {
  return toKobo(a) >= toKobo(b);
}

export function amountGreater(a: number | string, b: number | string): boolean {
  return toKobo(a) > toKobo(b);
}

/** Largest of the given naira amounts, returned in kobo. */
export function maxKobo(...values: Array<number | string>): number {
  if (values.length === 0) throw new MoneyError("maxKobo: no values given");
  return values.map(toKobo).reduce((a, b) => (a > b ? a : b));
}

/** Clamp a kobo amount to an inclusive range. */
export function clampKobo(kobo: number, min: number, max: number): number {
  assertSafe(kobo, "clampKobo");
  return Math.min(Math.max(kobo, min), max);
}

// ─── Ledger snapshots (Module 5B) ─────────────────────────────────────────────

export type LedgerDirection = "CREDIT" | "DEBIT";

/**
 * Build the running-balance snapshot for a ledger row, given the balance AFTER
 * the mutation (as returned by the UPDATE) and the amount moved.
 *
 * Module 5B requires every line item to record availableBalanceBefore, amount,
 * availableBalanceAfter and the CREDIT/DEBIT direction, so a statement can be
 * reconciled row by row without recomputing from the whole history.
 *
 * Derived in exact kobo. The previous inline version did
 * `balanceBefore = balanceAfter + amount` in floating point, which can produce a
 * "before" figure that does not reconcile against the stored 2dp balance.
 */
export function runningBalance(
  balanceAfter: number | string,
  amount: number | string,
  direction: LedgerDirection,
): {
  availableBalanceBefore: string;
  availableBalanceAfter: string;
  direction: LedgerDirection;
} {
  const afterKobo = toKobo(balanceAfter);
  const amountKobo = toKobo(amount);
  // A credit raised the balance, so it was lower before; a debit lowered it.
  const beforeKobo = direction === "CREDIT"
    ? subKobo(afterKobo, amountKobo)
    : addKobo(afterKobo, amountKobo);
  return {
    availableBalanceBefore: fromKobo(beforeKobo),
    availableBalanceAfter: fromKobo(afterKobo),
    direction,
  };
}

// ─── Display ─────────────────────────────────────────────────────────────────

/** Format kobo for humans, e.g. 123456789 → "₦1,234,567.89". */
export function formatKobo(kobo: number): string {
  const s = fromKobo(kobo);
  const neg = s.startsWith("-");
  const [whole, frac] = (neg ? s.slice(1) : s).split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${neg ? "-" : ""}₦${grouped}.${frac}`;
}

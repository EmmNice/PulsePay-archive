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
    throw new MoneyError(`${context}: ${kobo} is not a whole number of kobo`);
  }
  if (Math.abs(kobo) > MAX_SAFE_KOBO) {
    throw new MoneyError(`${context}: ${kobo} kobo exceeds the exact-integer range`);
  }
  return kobo;
}

export function toKobo(value: number | string): number {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new MoneyError(`Cannot convert ${value} to kobo`);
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

export function decimalPlacesOf(value: unknown): number {
  if (value === null || value === undefined) return 0;
  const raw = String(value).trim();
  if (raw === "") return 0;

  const exponential = /^[+-]?(\d*)(?:\.(\d*))?[eE]([+-]?\d+)$/.exec(raw);
  if (exponential) {
    if (!Number.isFinite(Number(raw))) return 0;
    const fraction = (exponential[2] ?? "").replace(/0+$/, "");
    const places = fraction.length - Number(exponential[3]);
    return places > 0 ? places : 0;
  }

  if (!raw.includes(".")) return 0;
  const fraction = raw.slice(raw.indexOf(".") + 1).replace(/0+$/, "");
  return fraction.length;
}

export const MAX_CUSTOMER_AMOUNT_KOBO = 9_999_999_999;
export const MAX_CUSTOMER_AMOUNT_NGN = "99999999.99";

export type AmountRejection =
  | "MISSING"
  | "MALFORMED"
  | "NOT_POSITIVE"
  | "TOO_PRECISE"
  | "ABOVE_MAXIMUM";

export type AmountParse =
  | {
      ok: true;
      kobo: number;
      naira: string;
    }
  | { ok: false; reason: AmountRejection; message: string };

export interface AmountParseOptions {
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

  const shape = /^(-?)(\d+)(?:\.(\d+))?$/.exec(raw);
  if (!shape) {
    return {
      ok: false,
      reason: "MALFORMED",
      message: "Enter an amount in naira and kobo — digits only, with at most two decimal places.",
    };
  }
  const [, sign, whole, fractionRaw = ""] = shape;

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

export function tryToKobo(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  try {
    return toKobo(value as number | string);
  } catch {
    return null;
  }
}

export function fromKobo(kobo: number): string {
  assertSafe(kobo, `fromKobo(${kobo})`);
  const neg = kobo < 0;
  const abs = Math.abs(kobo);
  const naira = Math.floor(abs / 100);
  const rem = abs % 100;
  return `${neg ? "-" : ""}${naira}.${String(rem).padStart(2, "0")}`;
}

export function koboToNumber(kobo: number): number {
  assertSafe(kobo, `koboToNumber(${kobo})`);
  return kobo / 100;
}

export function addKobo(...values: number[]): number {
  return assertSafe(values.reduce((a, b) => a + b, 0), "addKobo");
}

export function subKobo(a: number, b: number): number {
  return assertSafe(a - b, "subKobo");
}

export function sumKobo(values: Array<number | string | null | undefined>): number {
  let total = 0;
  for (const v of values) {
    const k = tryToKobo(v);
    if (k !== null) total += k;
  }
  return assertSafe(total, "sumKobo");
}

export function percentOfKobo(kobo: number, percent: number): number {
  assertSafe(kobo, "percentOfKobo");
  if (!Number.isFinite(percent)) throw new MoneyError(`percentOfKobo: ${percent} is not a finite percentage`);
  const scaledPercent = Math.round(percent * 10_000);
  const numerator = kobo * scaledPercent;
  if (!Number.isSafeInteger(numerator)) {
    throw new MoneyError(`percentOfKobo: ${kobo} × ${percent}% overflows the exact-integer range`);
  }
  return assertSafe(roundHalfUpDiv(numerator, 1_000_000), "percentOfKobo");
}

function roundHalfUpDiv(numerator: number, denominator: number): number {
  const sign = numerator < 0 ? -1 : 1;
  const abs = Math.abs(numerator);
  return sign * Math.floor((abs + Math.floor(denominator / 2)) / denominator);
}

export function amountsEqual(a: number | string, b: number | string): boolean {
  return toKobo(a) === toKobo(b);
}

export function amountAtLeast(a: number | string, b: number | string): boolean {
  return toKobo(a) >= toKobo(b);
}

export function amountGreater(a: number | string, b: number | string): boolean {
  return toKobo(a) > toKobo(b);
}

export function maxKobo(...values: Array<number | string>): number {
  if (values.length === 0) throw new MoneyError("maxKobo: no values given");
  return values.map(toKobo).reduce((a, b) => (a > b ? a : b));
}

export function clampKobo(kobo: number, min: number, max: number): number {
  assertSafe(kobo, "clampKobo");
  return Math.min(Math.max(kobo, min), max);
}

export type LedgerDirection = "CREDIT" | "DEBIT";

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
  const beforeKobo = direction === "CREDIT"
    ? subKobo(afterKobo, amountKobo)
    : addKobo(afterKobo, amountKobo);
  return {
    availableBalanceBefore: fromKobo(beforeKobo),
    availableBalanceAfter: fromKobo(afterKobo),
    direction,
  };
}

export function formatKobo(kobo: number): string {
  const s = fromKobo(kobo);
  const neg = s.startsWith("-");
  const [whole, frac] = (neg ? s.slice(1) : s).split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${neg ? "-" : ""}₦${grouped}.${frac}`;
}

const MINOR_UNITS_PER_MAJOR: Record<string, number> = {
  USD: 100,
  NGN: 100,
};

const DEFAULT_MINOR_PER_MAJOR = 100;

export type SwervAmountUnit = "major" | "minor";

export function swervAmountUnit(): SwervAmountUnit {
  return process.env.SWERV_AMOUNT_UNIT === "major" ? "major" : "minor";
}

function minorPerMajor(currency: string): number {
  return MINOR_UNITS_PER_MAJOR[currency?.toUpperCase()] ?? DEFAULT_MINOR_PER_MAJOR;
}

function roundToCurrencyPrecision(amountMajor: number, currency: string): number {
  const per = minorPerMajor(currency);
  return Math.round(amountMajor * per) / per;
}

export function toWireAmount(amountMajor: number, currency: string): number {
  assertFiniteAmount(amountMajor, "toWireAmount");
  if (swervAmountUnit() === "minor") {
    return Math.round(amountMajor * minorPerMajor(currency));
  }
  return roundToCurrencyPrecision(amountMajor, currency);
}

export function fromWireAmount(
  amountWire: number | null | undefined,
  currency: string,
): number {
  if (amountWire === null || amountWire === undefined) return 0;
  assertFiniteAmount(amountWire, "fromWireAmount");
  if (swervAmountUnit() === "minor") {
    return roundToCurrencyPrecision(amountWire / minorPerMajor(currency), currency);
  }
  return roundToCurrencyPrecision(amountWire, currency);
}

function assertFiniteAmount(value: unknown, fn: string): void {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(
      `[Swerv/${fn}] expected a finite number, received ${JSON.stringify(value)}. ` +
        `Refusing to convert a non-numeric amount — a NaN would propagate into the ledger.`,
    );
  }
}

export function describeAmountUnit(): string {
  const unit = swervAmountUnit();
  return unit === "minor"
    ? "minor units (÷100 on read, ×100 on write) — Swerv-confirmed default"
    : "major units (1:1) — OVERRIDDEN via SWERV_AMOUNT_UNIT=major, contrary to Swerv's confirmation";
}

export interface ReadAmountResult {
  major: number;
  raw: number | null;
  unit: "major" | "minor";
  inferred: boolean;
}

export function readSwervAmount(
  amountWire: number | null | undefined,
  currency: string,
): ReadAmountResult {
  if (amountWire === null || amountWire === undefined) {
    return { major: 0, raw: null, unit: swervAmountUnit(), inferred: false };
  }
  assertFiniteAmount(amountWire, "readSwervAmount");

  if (!Number.isInteger(amountWire)) {
    return {
      major: Math.round(amountWire * 100) / 100,
      raw: amountWire,
      unit: "major",
      inferred: true,
    };
  }

  return {
    major: fromWireAmount(amountWire, currency),
    raw: amountWire,
    unit: swervAmountUnit(),
    inferred: false,
  };
}

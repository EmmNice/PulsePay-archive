/**
 * Whole kobo, the only unit money arithmetic is done in. Floating-point naira is inexact
 * (`0.1 + 0.2` is not `0.3`), so sums and comparisons convert to integer kobo and back for the result.
 */
export function toKobo(naira: number): number {
  return Math.round(naira * 100);
}

export function fromKobo(kobo: number): number {
  return Math.round(kobo) / 100;
}

/**
 * A money value from the API, as a number, or null when it is absent or not a number. Accepts
 * strings because PostgreSQL `numeric` columns (balances, amounts, fees) serialise as strings.
 */
export function toMoneyNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

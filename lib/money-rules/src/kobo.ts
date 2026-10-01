/**
 * Whole kobo, the only unit money arithmetic is done in.
 *
 * Naira amounts arrive as JavaScript numbers (or strings, for `numeric` columns), and binary floating
 * point cannot represent most of them exactly: `0.1 + 0.2` is not `0.3`. Every comparison and sum in
 * this package therefore converts to integer kobo first and back to naira only for the result.
 */
export function toKobo(naira: number): number {
  return Math.round(naira * 100);
}

export function fromKobo(kobo: number): number {
  return Math.round(kobo) / 100;
}

/**
 * A money value from the API, as a number, or null when it is absent or not a number.
 *
 * The API sends `numeric` columns — balances, amounts, fees — as STRINGS, because that is how
 * PostgreSQL's `numeric` type serialises. A rule that only accepted `number` quietly treated every real
 * balance as unknown, which is how the mobile affordability check came to approve everything.
 */
export function toMoneyNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

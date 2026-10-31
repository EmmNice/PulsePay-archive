/*
 * Money arithmetic for Fin's calculators.
 *
 * Every calculation runs in whole kobo so that adding, splitting and compounding never drift by a
 * fraction of a naira. Values come in and go out as naira (the unit every other Fin module uses).
 */

export type Kobo = number;

export function toKobo(naira: number): Kobo {
  if (!Number.isFinite(naira)) return 0;
  return Math.round(naira * 100);
}

export function fromKobo(kobo: Kobo): number {
  return Math.round(kobo) / 100;
}

/** "₦12,500" or "₦12,500.50". Whole naira drop the decimals. */
export function naira(amount: number): string {
  const rounded = Math.round(amount * 100) / 100;
  const whole = Number.isInteger(rounded);
  return `₦${rounded.toLocaleString("en-NG", {
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}

/** Round up to the next multiple of `step` naira. Used for targets a person can remember. */
export function roundUpTo(amount: number, step: number): number {
  if (step <= 0) return amount;
  return Math.ceil(amount / step) * step;
}

/** Split `total` kobo across weights so the parts add back to exactly `total`. */
export function splitByWeights(total: Kobo, weights: readonly number[]): Kobo[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum <= 0) return weights.map(() => 0);
  const raw = weights.map((w) => (total * w) / sum);
  const floors = raw.map(Math.floor);
  let leftover = total - floors.reduce((a, b) => a + b, 0);
  const order = raw
    .map((v, i) => ({ i, frac: v - Math.floor(v) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (const { i } of order) {
    if (leftover <= 0) break;
    floors[i] += 1;
    leftover -= 1;
  }
  return floors;
}

export function percent(part: number, whole: number): number | null {
  if (!whole) return null;
  return Math.round((part / whole) * 1000) / 10;
}

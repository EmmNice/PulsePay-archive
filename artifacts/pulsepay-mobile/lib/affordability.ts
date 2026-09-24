function toKobo(naira: number): number {
  return Math.round(naira * 100);
}

export type Affordability =
  | { known: false; affordable: true; shortfall: 0 }
  | { known: true; affordable: true; shortfall: 0 }
  | { known: true; affordable: false; shortfall: number };

const UNKNOWN: Affordability = { known: false, affordable: true, shortfall: 0 };
const AFFORDABLE: Affordability = { known: true, affordable: true, shortfall: 0 };

export function checkAffordability(
  payable: number | null | undefined,
  balance: number | null | undefined,
): Affordability {
  if (typeof balance !== 'number' || !Number.isFinite(balance)) return UNKNOWN;

  if (typeof payable !== 'number' || !Number.isFinite(payable)) return UNKNOWN;

  if (payable <= 0) return AFFORDABLE;

  const payableKobo = toKobo(payable);
  const balanceKobo = toKobo(balance);
  if (balanceKobo >= payableKobo) return AFFORDABLE;

  return {
    known: true,
    affordable: false,
    shortfall: (payableKobo - balanceKobo) / 100,
  };
}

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
  payable: number | string | null | undefined,
  balance: number | string | null | undefined,
): Affordability {
  const parsedBalance = coerce(balance);
  const parsedPayable = coerce(payable);

  if (parsedBalance === null) return UNKNOWN;

  if (parsedPayable === null) return UNKNOWN;

  if (parsedPayable <= 0) return AFFORDABLE;

  const payableKobo = toKobo(parsedPayable);
  const balanceKobo = toKobo(parsedBalance);
  if (balanceKobo >= payableKobo) return AFFORDABLE;

  return {
    known: true,
    affordable: false,
    shortfall: (payableKobo - balanceKobo) / 100,
  };
}

function coerce(value: number | string | null | undefined): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

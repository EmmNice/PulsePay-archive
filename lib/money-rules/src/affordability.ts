import { toKobo, toMoneyNumber } from "./kobo";

/**
 * Whether the customer can afford a payment, checked before they confirm.
 *
 * A courtesy only; the server refuses overspends under a row lock. Accepts strings because the API
 * sends `wallets.balance` (numeric) as a string; rejecting strings would make every balance unknown.
 */
export type Affordability =
  | { known: false; affordable: true; shortfall: 0 }
  | { known: true; affordable: true; shortfall: 0 }
  | { known: true; affordable: false; shortfall: number };

/** Unknown counts as affordable so a failed balance load does not block payment; the server decides. */
const UNKNOWN: Affordability = { known: false, affordable: true, shortfall: 0 };
const AFFORDABLE: Affordability = { known: true, affordable: true, shortfall: 0 };

export function checkAffordability(
  payable: number | string | null | undefined,
  balance: number | string | null | undefined,
): Affordability {
  const parsedBalance = toMoneyNumber(balance);
  const parsedPayable = toMoneyNumber(payable);

  if (parsedBalance === null || parsedPayable === null) return UNKNOWN;
  if (parsedPayable <= 0) return AFFORDABLE;

  const payableKobo = toKobo(parsedPayable);
  const balanceKobo = toKobo(parsedBalance);
  if (balanceKobo >= payableKobo) return AFFORDABLE;

  return { known: true, affordable: false, shortfall: (payableKobo - balanceKobo) / 100 };
}

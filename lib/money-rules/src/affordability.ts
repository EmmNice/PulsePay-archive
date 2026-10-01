import { toKobo, toMoneyNumber } from "./kobo";

/**
 * Whether the customer can afford a payment before they are asked to confirm it.
 *
 * This is a courtesy, not the control — the server refuses an overspend under a row lock regardless.
 * It exists so a customer is told "you are ₦150 short" on the review screen rather than after entering
 * their PIN.
 *
 * Accepts strings because the API sends balances as strings: `wallets.balance` is a `numeric` column.
 * The mobile copy of this rule accepted only numbers, so every real balance read as UNKNOWN — and
 * UNKNOWN is deliberately treated as affordable, so mobile never warned anyone about anything.
 */
export type Affordability =
  | { known: false; affordable: true; shortfall: 0 }
  | { known: true; affordable: true; shortfall: 0 }
  | { known: true; affordable: false; shortfall: number };

/**
 * Unknown is affordable on purpose. Refusing to show the confirm button because a balance failed to
 * load would block a payment the customer can make; the server is the one that decides.
 */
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

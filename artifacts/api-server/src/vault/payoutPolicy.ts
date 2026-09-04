/**
 * When a vault payout lands, and until when it can be called back.
 *
 * ## Why a delay at all
 *
 * A vault withdrawal used to credit the wallet inside the same transaction that broke the
 * vault. That is the fastest possible path and it is also the one with no defence: the first
 * time the customer learns their savings have gone is when they notice the balance, and by then
 * the money is spendable and gone.
 *
 * A hold turns the withdrawal into something reversible. The customer is emailed the moment it
 * is requested, and for the length of the hold they — or support — can cancel it and put the
 * principal back. That window is the entire anti-fraud value; the delay itself is incidental.
 *
 * ## Why thirty minutes
 *
 * Long enough that an email has arrived and been read, short enough that a customer who
 * genuinely needs their savings is not stranded. It is stated once, here, because a settlement
 * delay that differs between the code that schedules it and the code that displays it is a
 * support ticket every time.
 */

/** How long a payout is held before it is credited. */
export const VAULT_PAYOUT_HOLD_MINUTES = 30;
const HOLD_MS = VAULT_PAYOUT_HOLD_MINUTES * 60 * 1000;

/** Lifecycle of a pending payout. Text in the column, per the no-pgEnum convention. */
export const PAYOUT_PENDING = "pending" as const;
export const PAYOUT_CREDITED = "credited" as const;
export const PAYOUT_CANCELLED = "cancelled" as const;
export const PAYOUT_FAILED = "failed" as const;

export type VaultPayoutStatus =
  | typeof PAYOUT_PENDING
  | typeof PAYOUT_CREDITED
  | typeof PAYOUT_CANCELLED
  | typeof PAYOUT_FAILED;

/** When a payout requested now becomes creditable. */
export function payoutAvailableAt(requestedAt: Date = new Date()): Date {
  return new Date(requestedAt.getTime() + HOLD_MS);
}

/**
 * Whether a payout is still callable back.
 *
 * Only a `pending` payout can be cancelled, and only before it settles. Deliberately compared
 * against `availableAt` rather than "is it still within 30 minutes of the request": the two
 * differ if the settlement cron is late, and in that gap the money has NOT moved — so the
 * customer must still be able to stop it. Tying cancellation to the request time instead would
 * close the window while the money was still sitting there, which is the one combination that
 * would let a fraudulent withdrawal through *because* our own job was slow.
 */
export function isCancellable(
  payout: { status: string; availableAt: Date | string | null },
  now: Date = new Date(),
): boolean {
  if (payout.status !== PAYOUT_PENDING) return false;
  if (!payout.availableAt) return false;
  const at = payout.availableAt instanceof Date ? payout.availableAt : new Date(payout.availableAt);
  if (Number.isNaN(at.getTime())) return false;
  return now.getTime() < at.getTime();
}

/**
 * Whether a payout is due to be credited.
 *
 * `pending` and past its `availableAt`. A cancelled or already-credited payout is never due,
 * which is what keeps the settlement job from paying one twice if it runs concurrently — though
 * the real guarantee is the conditional claim in the job itself, not this.
 */
export function isDue(
  payout: { status: string; availableAt: Date | string | null },
  now: Date = new Date(),
): boolean {
  if (payout.status !== PAYOUT_PENDING) return false;
  if (!payout.availableAt) return false;
  const at = payout.availableAt instanceof Date ? payout.availableAt : new Date(payout.availableAt);
  if (Number.isNaN(at.getTime())) return false;
  return now.getTime() >= at.getTime();
}

/** Minutes left on the hold, floored at zero. For the app's "arrives in ~N minutes" line. */
export function minutesRemaining(
  availableAt: Date | string | null,
  now: Date = new Date(),
): number {
  if (!availableAt) return 0;
  const at = availableAt instanceof Date ? availableAt : new Date(availableAt);
  if (Number.isNaN(at.getTime())) return 0;
  return Math.max(0, Math.ceil((at.getTime() - now.getTime()) / 60000));
}

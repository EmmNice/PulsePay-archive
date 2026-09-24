export const VAULT_PAYOUT_HOLD_MINUTES = 30;
const HOLD_MS = VAULT_PAYOUT_HOLD_MINUTES * 60 * 1000;

export const PAYOUT_PENDING = "pending" as const;
export const PAYOUT_CREDITED = "credited" as const;
export const PAYOUT_CANCELLED = "cancelled" as const;
export const PAYOUT_FAILED = "failed" as const;

export type VaultPayoutStatus =
  | typeof PAYOUT_PENDING
  | typeof PAYOUT_CREDITED
  | typeof PAYOUT_CANCELLED
  | typeof PAYOUT_FAILED;

export function payoutAvailableAt(requestedAt: Date = new Date()): Date {
  return new Date(requestedAt.getTime() + HOLD_MS);
}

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

export function minutesRemaining(
  availableAt: Date | string | null,
  now: Date = new Date(),
): number {
  if (!availableAt) return 0;
  const at = availableAt instanceof Date ? availableAt : new Date(availableAt);
  if (Number.isNaN(at.getTime())) return 0;
  return Math.max(0, Math.ceil((at.getTime() - now.getTime()) / 60000));
}

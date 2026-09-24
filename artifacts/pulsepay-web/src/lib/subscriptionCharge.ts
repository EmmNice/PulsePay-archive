export interface SubscriptionChargeSource {
  amount?: string | number | null;
  displayConvenienceFee?: string | number | null;
  displayExpectedTotal?: string | number | null;
}

export interface SubscriptionChargeDisplay {
  headline: string;
  caption: string | null;
}

export function subscriptionChargeDisplay(
  sub: SubscriptionChargeSource,
  formatMoney: (amount: number) => string,
): SubscriptionChargeDisplay {
  const base = Number(sub.amount);
  const plain = { headline: formatMoney(base), caption: null };

  const fee = Number(sub.displayConvenienceFee);
  const total = Number(sub.displayExpectedTotal);

  if (sub.displayConvenienceFee == null || sub.displayExpectedTotal == null) return plain;
  if (!Number.isFinite(base) || base <= 0) return plain;
  if (!Number.isFinite(fee) || fee <= 0) return plain;
  if (!Number.isFinite(total) || total <= 0) return plain;

  return {
    headline: formatMoney(total),
    caption: `Expected: ${formatMoney(base)} package + ${formatMoney(fee)} fee`,
  };
}

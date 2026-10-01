import type { UtilityCharge } from '@workspace/money-rules';

/**
 * The itemised rows a checkout sheet shows for a utility payment.
 *
 * Presentation only. The arithmetic — bill plus fee, in kobo, and whether a total can be quoted at all
 * — is `utilityCharge` / `canQuoteTotal` in `@workspace/money-rules`, shared with web.
 */
export function utilityFeeRows(
  charge: UtilityCharge,
  labels: { base: string; fee?: string; total?: string },
): Array<{ label: string; value: string; muted?: boolean; strong?: boolean }> {
  const naira = (n: number) =>
    `₦${n.toLocaleString('en-NG', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
  return [
    { label: labels.base, value: naira(charge.base) },
    {
      label: labels.fee ?? 'Service fee',
      value: charge.fee > 0 ? naira(charge.fee) : 'Free',
      muted: charge.fee === 0,
    },
    { label: labels.total ?? 'Total payable', value: naira(charge.total), strong: true },
  ];
}

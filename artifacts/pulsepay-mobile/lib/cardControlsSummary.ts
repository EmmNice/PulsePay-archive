export interface CardControlsPatch {
  onlinePaymentsEnabled?: unknown;
  contactlessEnabled?: unknown;
  spendingLimitUsd?: unknown;
}

function phrase(key: string, value: unknown): string | null {
  if (key === 'onlinePaymentsEnabled') {
    if (value === true) return 'Allow online payments';
    if (value === false) return 'Block online payments';
    return null;
  }
  if (key === 'contactlessEnabled') {
    if (value === true) return 'Allow contactless payments';
    if (value === false) return 'Block contactless payments';
    return null;
  }
  if (key === 'spendingLimitUsd') {
    if (value === null) return 'Remove the per-transaction limit';
    const amount = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(amount)) return null;
    return `Set the per-transaction limit to ${amount.toLocaleString('en-NG')}`;
  }
  return null;
}

export function describeControlChange(
  patch: CardControlsPatch | null | undefined,
  last4: string,
): string {
  const parts = Object.entries(patch ?? {})
    .map(([key, value]) => phrase(key, value))
    .filter((p): p is string => p !== null);

  const card = `your card ending ${last4}`;

  if (parts.length === 0) return `Update the spending controls on ${card}.`;
  if (parts.length === 1) return `${parts[0]} on ${card}.`;

  const last = parts[parts.length - 1]!;
  return `${parts.slice(0, -1).join(', ')} and ${last.charAt(0).toLowerCase()}${last.slice(1)} on ${card}.`;
}

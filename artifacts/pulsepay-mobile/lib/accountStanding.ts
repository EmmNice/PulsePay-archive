export const ULTIMATE_LABEL = 'Ultimate';

export const TIER_LABELS: Readonly<Record<0 | 1 | 2 | 3, string>> = {
  0: 'Basic',
  1: 'Standard',
  2: 'Pro',
  3: 'Premium',
} as const;

export interface AccountStanding {
  label: string;
  badge: string | null;
  headline: string;
}

function normaliseTier(value: unknown): 0 | 1 | 2 | 3 {
  const n = Math.floor(Number(value ?? 0));
  if (!Number.isFinite(n) || n < 0) return 0;
  return (n > 3 ? 3 : n) as 0 | 1 | 2 | 3;
}

export function accountStanding(
  user:
    | { kycTier?: number | null; effectiveLimits?: { label?: string | null } | null }
    | null
    | undefined,
): AccountStanding {
  const tier = normaliseTier(user?.kycTier);
  const fromServer = typeof user?.effectiveLimits?.label === 'string'
    ? user.effectiveLimits.label.trim()
    : '';
  const label = fromServer || TIER_LABELS[tier];
  const isUltimate = label === ULTIMATE_LABEL;
  return {
    label,
    badge: isUltimate ? null : `Tier ${tier}`,
    headline: isUltimate ? label : `Tier ${tier} · ${label}`,
  };
}

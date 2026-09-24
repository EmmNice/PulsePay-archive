export const TIER_LABELS: Record<number, string> = {
  0: "Basic",
  1: "Standard",
  2: "Pro",
  3: "Premium",
};

export const ULTIMATE_LABEL = "Ultimate";

export function hasUltimateGrant(user: unknown): boolean {
  const u = (user ?? {}) as Record<string, unknown>;
  const tier = Number(u.kycTier ?? 0);
  if (tier !== 3) return false;
  const daily = Number(u.premiumVipDailyNgn ?? 0);
  const perTxn = Number(u.premiumVipPerTxnNgn ?? 0);
  return (Number.isFinite(daily) && daily > 0) || (Number.isFinite(perTxn) && perTxn > 0);
}

export interface AccountStanding {
  label: string;
  badge: string | null;
  headline: string;
  next: string;
  isUltimate: boolean;
  tier: number;
}

export function accountStanding(user: unknown): AccountStanding {
  const tier = Number((user as any)?.kycTier ?? 0);
  const serverLabel = (user as any)?.effectiveLimits?.label;
  const ultimate = serverLabel === ULTIMATE_LABEL || hasUltimateGrant(user);

  if (ultimate) {
    return {
      label: ULTIMATE_LABEL,
      badge: null,
      headline: ULTIMATE_LABEL,
      next: "Raised limits approved — the highest standing on PulsePay",
      isUltimate: true,
      tier,
    };
  }

  const label = (typeof serverLabel === "string" && serverLabel.trim()) || TIER_LABELS[tier] || TIER_LABELS[0]!;
  const next =
    tier === 0
      ? "Verify your BVN to unlock transfers"
      : tier === 1
        ? "Verify your NIN to raise your limits"
        : tier === 2
          ? "Add your address to reach Premium"
          :
            "Request Ultimate to raise your limits further";

  return {
    label,
    badge: `Tier ${tier}`,
    headline: `Tier ${tier} · ${label}`,
    next,
    isUltimate: false,
    tier,
  };
}

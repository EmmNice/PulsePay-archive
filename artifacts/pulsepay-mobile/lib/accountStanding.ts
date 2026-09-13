/**
 * What to call a customer's account standing, grant-aware.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Why this is its own module
 *
 * It has to be unit-testable, and `lib/kyc.ts` cannot be: that file imports `@/lib/api`, and the `@/`
 * alias is resolved by Metro and by the tsconfig paths but NOT by the vitest config for modules
 * inside `lib/` — the same constraint recorded at the top of `receiptFields.ts`. So this module is
 * deliberately pure: no imports at all, no `@/`, nothing platform-bound.
 *
 * ## What it fixes
 *
 * Reported twice on the same account. The limit-upgrade screen correctly said "Your account is
 * Ultimate" while the account screen said "Tier 3 · Premium". Two separate defects were behind it:
 *
 *  1. Each screen hand-rolled `effectiveLimits?.label ?? TIER_DISPLAY[tier].label`, so fixing one did
 *     not fix the others.
 *  2. Even with the right label, they rendered `Tier {tier} · {label}` — which for a granted customer
 *     reads "Tier 3 · Ultimate", naming a ₦2,000,000 ceiling the customer is actually above.
 *
 * Ultimate is a reviewed limits grant that sits ON TOP of Tier 3; there is no tier 4. So a granted
 * customer gets the label alone and no tier chip, which is the same rule the web app applies in its
 * own `accountStanding` (where `badge` is null for Ultimate).
 */

/**
 * What the grant is called. Deliberately not any tier's name — it is not a tier.
 *
 * Matches `ULTIMATE_LABEL` in the web app and `ACCOUNT_UPGRADE_LABEL` on the server, which is the
 * value `effectiveLimits.label` carries for a granted customer.
 */
export const ULTIMATE_LABEL = 'Ultimate';

/**
 * The tier names, and the single source of them for display purposes.
 *
 * `TIER_DISPLAY` in `lib/kyc.ts` carries the same four labels alongside each tier's figures; a parity
 * test asserts the two agree, so a rename cannot land in one and not the other. The labels live here
 * as well because this module must stay importable without the `@/` alias (see above).
 */
export const TIER_LABELS: Readonly<Record<0 | 1 | 2 | 3, string>> = {
  0: 'Basic',
  1: 'Standard',
  2: 'Pro',
  3: 'Premium',
} as const;

export interface AccountStanding {
  /** "Premium", or "Ultimate" for a granted customer. */
  label: string;
  /** "Tier 3" etc. Null for Ultimate, because a badge would then name a tier the label does not. */
  badge: string | null;
  /** `Tier 3 · Premium`, or just `Ultimate`. */
  headline: string;
}

/** Clamp whatever the API sent into a real tier, so a malformed value cannot blank the header. */
function normaliseTier(value: unknown): 0 | 1 | 2 | 3 {
  const n = Math.floor(Number(value ?? 0));
  if (!Number.isFinite(n) || n < 0) return 0;
  return (n > 3 ? 3 : n) as 0 | 1 | 2 | 3;
}

/**
 * Resolve the label and badge for a customer.
 *
 * Prefers the server's `effectiveLimits.label`, which is resolved by the same `limitsFor` that
 * ENFORCES the limits — so the badge cannot disagree with what the customer can actually spend, and
 * only the server knows about a per-customer grant. Falls back to the local table when the field is
 * absent, which happens on an older cached response.
 *
 * Total: never throws. The account header renders before the user fetch resolves, and a throw there
 * would blank the screen.
 */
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

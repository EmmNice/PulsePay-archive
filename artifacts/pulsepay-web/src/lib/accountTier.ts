/**
 * What to call a customer's account standing — tier, or the Ultimate grant on top of it.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## The bug this exists to fix
 *
 * Reported as: "when someone is verified they still remain in Pro tier instead of moving to our
 * Ultimate".
 *
 * Ultimate is not a KYC tier. There is no Tier 4. It is a compliance-approved LIMITS GRANT that
 * sits on top of Tier 3 (`ACCOUNT_UPGRADE_LABEL` in api-server/src/limits.ts, `applyPremiumVip`),
 * raising the daily ceiling from ₦2,000,000 to as much as ₦5,000,000. The server applies it
 * correctly — `applyPremiumVip` only takes effect at tier 3 and the risk engine measures a granted
 * customer against their real allowance.
 *
 * The CUSTOMER-FACING screens never knew about it. `Account.tsx` and `Profile.tsx` each mapped
 * `kycTier` straight to a label, so tier 3 always read "Pro Tier" and Account.tsx additionally said
 * "Maximum limits unlocked" — to a customer who had just been granted limits well beyond the
 * maximum. The same defect was already found and fixed twice on the server side, in the Fin
 * assistant (`ai/prompts/general.ts`) and the support context (`support/routes.ts`), whose comments
 * describe telling a granted customer they were "Tier 3 — Pro Tier" and then quoting the
 * ₦2,000,000 limit they no longer have. This is the third instance, on the screens the customer
 * actually looks at.
 *
 * ## Why it lives here rather than in each page
 *
 * Two screens had two copies of the tier table and both were wrong in the same way. A third copy
 * would have drifted too. One helper, one rule, and `accountTier.test.ts` pins the grant case.
 *
 * The grant fields arrive on the user object already: `toSafeUser` is a denylist and
 * `premiumVipDailyNgn` / `premiumVipPerTxnNgn` are not on it, so no API change was needed — the
 * data was there and nothing read it.
 */

/** Tier names as asked for, and as `tierNaming.test.ts` pins them on the server. */
export const TIER_LABELS: Record<number, string> = {
  0: "Basic",
  1: "Standard",
  2: "Premium",
  3: "Pro Tier",
};

/** What the grant is called. Deliberately not any tier's name — it is not a tier. */
export const ULTIMATE_LABEL = "Ultimate";

/**
 * Does this customer hold the Ultimate grant?
 *
 * Mirrors the server's `applyPremiumVip`: the grant only takes effect AT TIER 3, so a
 * `premium_vip_*` value on a tier-2 row is a pending or stale record and must not be presented as
 * an entitlement the customer does not yet have. Either column alone is enough — an approval may
 * raise the daily ceiling without touching the per-transaction one.
 */
export function hasUltimateGrant(user: unknown): boolean {
  const u = (user ?? {}) as Record<string, unknown>;
  const tier = Number(u.kycTier ?? 0);
  if (tier !== 3) return false;
  const daily = Number(u.premiumVipDailyNgn ?? 0);
  const perTxn = Number(u.premiumVipPerTxnNgn ?? 0);
  return (Number.isFinite(daily) && daily > 0) || (Number.isFinite(perTxn) && perTxn > 0);
}

export interface AccountStanding {
  /** "Ultimate" for a granted customer, otherwise the tier name. */
  label: string;
  /** "Tier 3" etc. Null for Ultimate, because the badge would then name a tier the label does not. */
  badge: string | null;
  /** `Tier 3 · Pro Tier`, or just `Ultimate`. */
  headline: string;
  /** What the customer can do next, or what they have already reached. */
  next: string;
  isUltimate: boolean;
  tier: number;
}

export function accountStanding(user: unknown): AccountStanding {
  const tier = Number((user as any)?.kycTier ?? 0);
  /*
   * ── THE SERVER'S LABEL WINS ────────────────────────────────────────────────
   *
   * `GET /api/auth/user` already returns `effectiveLimits.label`, resolved by `limitsFor` with the
   * grant applied — the same function that decides the limits actually enforced. The mobile app has
   * always read it; the web app did not, which is the whole reason this bug was web-only.
   *
   * Preferring it means the label a customer sees is produced by the code that enforces their
   * limits, rather than by a second rule on the client that can disagree with it. The local
   * computation below stays as the fallback for a cached response that predates the field.
   */
  const serverLabel = (user as any)?.effectiveLimits?.label;
  const ultimate = serverLabel === ULTIMATE_LABEL || hasUltimateGrant(user);

  if (ultimate) {
    return {
      label: ULTIMATE_LABEL,
      /*
       * No tier badge. "Tier 3" beside "Ultimate" invites the reading that Ultimate IS tier 3's
       * name, which is the confusion this whole helper exists to end — and the server's own
       * `tierNaming.test.ts` asserts the upgrade label is not any tier's name.
       */
      badge: null,
      headline: ULTIMATE_LABEL,
      next: "Raised limits approved — the highest standing on PulsePay",
      isUltimate: true,
      tier,
    };
  }

  /*
   * The server's label for the ordinary tiers too, so the two never disagree about wording. Falls
   * back to the local table when the field is absent.
   */
  const label = (typeof serverLabel === "string" && serverLabel.trim()) || TIER_LABELS[tier] || TIER_LABELS[0]!;
  const next =
    tier === 0
      ? "Verify your BVN to unlock transfers"
      : tier === 1
        ? "Verify your NIN to raise your limits"
        : tier === 2
          ? "Add your address to reach Pro Tier"
          : /*
             * Tier 3 without the grant. NOT "maximum limits unlocked" — that was false, because
             * Ultimate raises them further, and it told the customer there was nothing left to
             * reach at the exact moment there was.
             */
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

/**
 * Every screen that shows a tier badge must read the server's grant-aware label first.
 * ─────────────────────────────────────────────────────────────────────────────
 * Reported from a real account: the limit-upgrade screen correctly said "Your account is Ultimate"
 * with a ₦5,000,000 daily limit and no balance cap, while the profile card on the "More" tab still
 * showed "Premium". The grant WAS applied by the server — the badge just wasn't reading it.
 *
 * The cause was that `app/(tabs)/more.tsx` mapped `kycTier` straight to the local `TIER_DISPLAY`
 * table, which cannot know about a grant, while `app/account.tsx` and `app/profile.tsx` already
 * preferred `user.effectiveLimits.label`. One screen out of three drifting is exactly what a parity
 * test is for: this reads the source of each and fails the moment one stops preferring the server
 * label. It mirrors the server-side `tierNaming` parity test in api-server.
 *
 * These are the three screens that render a tier/label badge for the signed-in customer. The two
 * KYC screens (`app/kyc/index.tsx`, `app/kyc/success.tsx`) deliberately use the plain tier table:
 * they describe VERIFICATION progress, and Ultimate is a limits grant on top of Tier 3, not a KYC
 * tier — so they are correctly excluded here.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

function read(...parts: string[]): string {
  return readFileSync(join(__dirname, '..', '..', ...parts), 'utf8');
}

const BADGE_SCREENS = [
  ['More tab profile card', ['app', '(tabs)', 'more.tsx']],
  ['Account screen', ['app', 'account.tsx']],
  ['Personal details screen', ['app', 'profile.tsx']],
] as const;

describe('the tier badge is grant-aware on every screen that shows it', () => {
  it.each(BADGE_SCREENS)('%s prefers the server label before the local tier table', (_name, parts) => {
    const src = read(...parts);
    // The label expression must consult effectiveLimits, and it must do so BEFORE the local table:
    // `user?.effectiveLimits?.label ?? TIER_DISPLAY[...]`. Asserting the ordering, not just presence,
    // is what stops a screen from reading the grant and then overriding it with the tier row.
    expect(src, `${_name} never reads effectiveLimits.label`).toMatch(/effectiveLimits\?\.label/);
    const grantIdx = src.indexOf('effectiveLimits?.label');
    const tableIdx = src.indexOf('TIER_DISPLAY[');
    expect(tableIdx, `${_name} does not use TIER_DISPLAY at all`).toBeGreaterThan(-1);
    expect(
      grantIdx,
      `${_name} must reference effectiveLimits.label before TIER_DISPLAY, so the grant wins`,
    ).toBeLessThan(tableIdx);
  });
});

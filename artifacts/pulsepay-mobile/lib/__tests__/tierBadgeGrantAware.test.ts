/**
 * An Ultimate customer reads "Ultimate", on every screen, and never as a tier.
 * ─────────────────────────────────────────────────────────────────────────────
 * Reported twice from a real account, and the second report is why this file now tests behaviour
 * rather than only source text.
 *
 * First report: the More tab said "Premium" while the limit-upgrade screen said "Your account is
 * Ultimate". That looked like one screen forgetting to read `effectiveLimits`, and was fixed as such.
 *
 * Second report, same account, after that fix shipped: the account screen STILL said
 * "Tier 3 · Premium". The real cause was upstream of every screen — the mobile app hydrates its user
 * from `GET /api/auth/me` and from the login response, and **neither returned `effectiveLimits` at
 * all**. Only `GET /api/auth/user`, which mobile never calls, had it. So the grant-aware label was
 * always undefined on mobile and every screen fell back to its hardcoded tier table. A source-reading
 * test could not have caught that, because all three screens were reading the right field.
 *
 * The two lessons are both pinned below: the label resolution lives in ONE function
 * (`accountStanding`) that the screens delegate to, and the tier number is dropped for Ultimate
 * because that standing sits on top of Tier 3 rather than being a tier.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { accountStanding, ULTIMATE_LABEL, TIER_LABELS } from '../accountStanding';

function read(...parts: string[]): string {
  return readFileSync(join(__dirname, '..', '..', ...parts), 'utf8');
}

const BADGE_SCREENS = [
  ['More tab profile card', ['app', '(tabs)', 'more.tsx']],
  ['Account screen', ['app', 'account.tsx']],
  ['Personal details screen', ['app', 'profile.tsx']],
] as const;

describe('the grant-aware label is resolved in one place', () => {
  it.each(BADGE_SCREENS)('%s delegates to accountStanding', (_name, parts) => {
    const src = read(...parts);
    expect(src, `${_name} must call accountStanding`).toMatch(/accountStanding\(/);
    /*
     * And must NOT hand-roll the fallback chain. Three copies of
     * `effectiveLimits?.label ?? TIER_DISPLAY[...]` is how one of them came to also need the
     * Ultimate tier-number rule and not get it.
     */
    expect(src, `${_name} must not rebuild the label chain inline`).not.toMatch(
      /effectiveLimits\?\.label\s*\?\?/,
    );
  });
});

describe('a granted customer is not shown a tier', () => {
  const granted = { kycTier: 3, effectiveLimits: { label: ULTIMATE_LABEL } };

  it('shows the grant label alone', () => {
    const s = accountStanding(granted);
    expect(s.label).toBe('Ultimate');
    expect(s.headline).toBe('Ultimate');
  });

  it('drops the tier badge, so nothing implies Ultimate IS a tier', () => {
    // "Tier 3 · Ultimate" would name a ceiling (₦2,000,000) the customer is actually above.
    expect(accountStanding(granted).badge).toBeNull();
    expect(accountStanding(granted).headline).not.toContain('Tier 3');
  });
});

describe('an ordinary customer still reads their tier', () => {
  it.each([
    [0, 'Basic'],
    [1, 'Standard'],
    [2, 'Pro'],
    [3, 'Premium'],
  ])('tier %i reads "Tier %i · %s"', (tier, label) => {
    const s = accountStanding({ kycTier: tier, effectiveLimits: { label } });
    expect(s.label).toBe(label);
    expect(s.badge).toBe(`Tier ${tier}`);
    expect(s.headline).toBe(`Tier ${tier} · ${label}`);
  });

  it('prefers the server label over the local table, because only the server knows about a grant', () => {
    // Same tier, different server label: the server wins. This is the whole point of the field.
    expect(accountStanding({ kycTier: 3, effectiveLimits: { label: 'Ultimate' } }).label).toBe('Ultimate');
    expect(TIER_LABELS[3]).toBe('Premium');
  });

  it('falls back to the local table when the server did not send a label', () => {
    // An older response, or an endpoint that omits it. Must degrade, not blank out.
    expect(accountStanding({ kycTier: 2 }).label).toBe(TIER_LABELS[2]);
    expect(accountStanding({ kycTier: 2, effectiveLimits: null }).label).toBe(TIER_LABELS[2]);
    expect(accountStanding({ kycTier: 2, effectiveLimits: { label: '   ' } }).label).toBe(
      TIER_LABELS[2],
    );
  });

  it('survives a missing or malformed user, because the header renders before the fetch resolves', () => {
    expect(accountStanding(undefined).label).toBe(TIER_LABELS[0]);
    expect(accountStanding(null).badge).toBe('Tier 0');
    expect(accountStanding({ kycTier: 99 }).badge).toBe('Tier 3');
    expect(accountStanding({ kycTier: -4 }).badge).toBe('Tier 0');
  });
});

describe('the two label tables cannot drift', () => {
  it('TIER_LABELS agrees with the labels in TIER_DISPLAY', () => {
    /*
     * `lib/kyc.ts` keeps each tier's label beside its figures, and this module keeps the labels alone
     * because it must stay importable without the `@/` alias. Two copies, so this asserts they match
     * — read from source rather than imported, since importing kyc.ts is the very thing that fails.
     */
    const kyc = read('lib', 'kyc.ts');
    for (const [tier, label] of Object.entries(TIER_LABELS)) {
      expect(kyc, `TIER_DISPLAY is missing label '${label}' for tier ${tier}`).toContain(
        `label: '${label}'`,
      );
    }
  });
});

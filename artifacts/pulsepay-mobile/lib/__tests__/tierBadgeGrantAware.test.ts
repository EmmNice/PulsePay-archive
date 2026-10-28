import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { accountStanding, ULTIMATE_LABEL, TIER_LABELS } from '../accountStanding';

function read(...parts: string[]): string {
  return readFileSync(join(__dirname, '..', '..', ...parts), 'utf8');
}

const BADGE_SCREENS = [
  ['More screen profile card', ['app', 'account.tsx']],
  ['Account details screen', ['app', 'account-details.tsx']],
  ['Personal details screen', ['app', 'profile.tsx']],
] as const;

describe('the grant-aware label is resolved in one place', () => {
  it.each(BADGE_SCREENS)('%s delegates to accountStanding', (_name, parts) => {
    const src = read(...parts);
    expect(src, `${_name} must call accountStanding`).toMatch(/accountStanding\(/);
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
    expect(accountStanding({ kycTier: 3, effectiveLimits: { label: 'Ultimate' } }).label).toBe('Ultimate');
    expect(TIER_LABELS[3]).toBe('Premium');
  });

  it('falls back to the local table when the server did not send a label', () => {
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
    const kyc = read('lib', 'kyc.ts');
    for (const [tier, label] of Object.entries(TIER_LABELS)) {
      expect(kyc, `TIER_DISPLAY is missing label '${label}' for tier ${tier}`).toContain(
        `label: '${label}'`,
      );
    }
  });
});

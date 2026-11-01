import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  HIDE_BALANCE_KEY,
  MASKED_BALANCE,
  parseHideBalance,
  serialiseHideBalance,
  shouldMask,
} from '../balanceVisibility';

describe('the storage key', () => {
  it('is the specified key exactly', () => {
    expect(HIDE_BALANCE_KEY).toBe('@pulsepay_hide_balance');
  });

  it('is registered in PREFERENCE_KEYS so the full set stays discoverable', () => {
    const storage = readFileSync(join(import.meta.dirname, '..', 'secureStorage.ts'), 'utf8');
    expect(storage).toContain('hideBalance: "@pulsepay_hide_balance"');
  });

  it('is a PREFERENCE, not a credential', () => {
    const storage = readFileSync(join(import.meta.dirname, '..', 'secureStorage.ts'), 'utf8');
    const secure = storage.slice(
      storage.indexOf('export const SECURE_KEYS'),
      storage.indexOf('export const PREFERENCE_KEYS'),
    );
    expect(secure).not.toContain('hideBalance');
  });
});

describe('parseHideBalance', () => {
  it('reads a stored true', () => {
    expect(parseHideBalance('true')).toBe(true);
  });

  it('reads a stored false', () => {
    expect(parseHideBalance('false')).toBe(false);
  });

  it('defaults an absent preference to visible', () => {
    expect(parseHideBalance(null)).toBe(false);
    expect(parseHideBalance(undefined)).toBe(false);
    expect(parseHideBalance('')).toBe(false);
  });

  it('is strict rather than truthy, so a foreign value falls back to the default', () => {
    expect(parseHideBalance('TRUE')).toBe(false);
    expect(parseHideBalance('1')).toBe(false);
    expect(parseHideBalance('yes')).toBe(false);
    expect(parseHideBalance('{"hidden":true}')).toBe(false);
  });
});

describe('serialiseHideBalance', () => {
  it('round-trips both states', () => {
    expect(parseHideBalance(serialiseHideBalance(true))).toBe(true);
    expect(parseHideBalance(serialiseHideBalance(false))).toBe(false);
  });

  it('writes an explicit "false" rather than deleting the key', () => {
    expect(serialiseHideBalance(false)).toBe('false');
  });
});

describe('shouldMask', () => {
  it('masks when the customer hid the balance', () => {
    expect(shouldMask(true)).toBe(true);
  });

  it('shows when the customer did not', () => {
    expect(shouldMask(false)).toBe(false);
  });

  it('masks while the preference is still being read', () => {
    expect(shouldMask(null)).toBe(true);
  });
});

describe('the mask', () => {
  it('is a single constant, so the figure and its label cannot drift', () => {
    expect(MASKED_BALANCE).toBe('₦ *****');
    expect(MASKED_BALANCE).not.toMatch(/\d/);
  });
});

describe('BalanceCard wiring', () => {
  const card = readFileSync(
    join(import.meta.dirname, '..', '..', 'components', 'BalanceCard.tsx'),
    'utf8',
  );

  it('no longer holds the toggle in ephemeral component state', () => {
    expect(card).not.toContain('setHidden');
    expect(card).not.toContain('const [hidden, setHidden]');
  });

  it('reads the persisted preference', () => {
    expect(card).toContain('useBalanceVisibility()');
  });

  it('renders the shared mask constant rather than its own string', () => {
    expect(card).toContain('MASKED_BALANCE');
    expect(card).not.toMatch(/hidden \? '₦ \*+'/);
  });

  it('leaves the account number visible when the balance is hidden', () => {
    // The account line now sits above the balance, so it ends where the balance row begins.
    const start = card.indexOf('{accountNumber ? (');
    const end = card.indexOf('styles.balanceRow');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const acct = card.slice(start, end);
    expect(acct).toContain('{accountNumber}');
    expect(acct).not.toContain('hidden ?');
  });
});

describe('the toggle is local and instant', () => {
  const hook = readFileSync(
    join(import.meta.dirname, '..', '..', 'hooks', 'useBalanceVisibility.ts'),
    'utf8',
  );

  it('makes no network call', () => {
    expect(hook).not.toContain('api.');
    expect(hook).not.toContain('fetch(');
    expect(hook).not.toContain('useQuery');
  });

  it('updates state before persisting, so the UI never waits on storage', () => {
    const toggle = hook.slice(hook.indexOf('const toggle ='), hook.indexOf('return {'));
    expect(toggle.indexOf('setPreference(next)')).toBeLessThan(toggle.indexOf('preferenceStore.set'));
  });

  it('derives the next value from the masked state, not the raw preference', () => {
    expect(hook).toContain('const next = !shouldMask(preference)');
  });
});

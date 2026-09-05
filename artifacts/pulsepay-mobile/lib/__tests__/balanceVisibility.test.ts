/**
 * The persisted eye toggle.
 *
 * The toggle was `useState(false)`, so hiding the balance lasted until the component
 * unmounted — backgrounding, navigating away, or a cold start all put the figure back on
 * screen. Somebody hides their balance because of who might see the phone, and the phone
 * being picked up later is exactly when the preference needs to still hold.
 *
 * The subtle part, and the reason these are pure functions rather than inline logic, is
 * the three-state preference: hidden, visible, and NOT READ YET. Collapsing the third into
 * "visible" would flash the real balance for a frame on every launch by a customer who had
 * hidden it — a privacy control leaking the thing it protects, on every single launch.
 */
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
    /*
     * Pinned because a storage key is a compatibility surface: renaming it silently resets
     * the preference for everyone who had set it, and the symptom — "the app forgot that I
     * hid my balance" — is the same symptom as the bug this feature fixes.
     */
    expect(HIDE_BALANCE_KEY).toBe('@pulsepay_hide_balance');
  });

  it('is registered in PREFERENCE_KEYS so the full set stays discoverable', () => {
    const storage = readFileSync(join(import.meta.dirname, '..', 'secureStorage.ts'), 'utf8');
    expect(storage).toContain('hideBalance: "@pulsepay_hide_balance"');
  });

  it('is a PREFERENCE, not a credential', () => {
    /*
     * It conceals a figure from someone glancing at the screen and grants nothing — the
     * balance is fetched and authorised identically either way. Putting it in secure
     * storage would imply it protects something it does not.
     */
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
    // A first-time customer should see their balance. An app that hides it by default is
    // broken, not private.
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
    /*
     * So that "I chose to show it" and "I have never chosen" stay distinguishable in
     * storage. Nothing depends on that today — both render visible — but a future
     * default-to-hidden policy would need to tell them apart, and by then the data would
     * be gone.
     */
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
    /*
     * THE important case. Storage is asynchronous; if the unresolved state rendered as
     * visible, every launch by a customer who had hidden their balance would flash the
     * real figure before masking it.
     *
     * The asymmetry is deliberate: the cost of masking-when-unknown is a brief `₦ *****`
     * for customers who never hid anything. The cost of the other choice is showing the
     * balance to whoever they were hiding it from.
     */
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
    /*
     * `useState(false)` on its own is not the tell — `copied` legitimately uses it. What
     * must be gone is the SETTER for the hidden flag, which is what made the preference
     * die with the component.
     */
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
    /*
     * Pre-existing and deliberate: hiding the balance is about the amount, and a customer
     * who has hidden it still needs to read out their account number to receive money.
     * Re-asserted because this change touches the same component.
     */
    const acct = card.slice(card.indexOf('{accountNumber ? ('), card.indexOf('styles.actions'));
    expect(acct).not.toContain('hidden ?');
  });
});

describe('the toggle is local and instant', () => {
  const hook = readFileSync(
    join(import.meta.dirname, '..', '..', 'hooks', 'useBalanceVisibility.ts'),
    'utf8',
  );

  it('makes no network call', () => {
    /*
     * It is per-device by nature — hiding a balance on a shared phone says nothing about a
     * tablet — and routing it through an API would make a toggle that must feel instant
     * depend on a round trip.
     */
    expect(hook).not.toContain('api.');
    expect(hook).not.toContain('fetch(');
    expect(hook).not.toContain('useQuery');
  });

  it('updates state before persisting, so the UI never waits on storage', () => {
    const toggle = hook.slice(hook.indexOf('const toggle ='), hook.indexOf('return {'));
    expect(toggle.indexOf('setPreference(next)')).toBeLessThan(toggle.indexOf('preferenceStore.set'));
  });

  it('derives the next value from the masked state, not the raw preference', () => {
    /*
     * While the preference is unknown the balance is masked, so the button reads "Show
     * balance" and must SHOW. Flipping the raw `null` would go to `true` — hide — and the
     * customer would tap "Show balance" and watch nothing happen.
     */
    expect(hook).toContain('const next = !shouldMask(preference)');
  });
});

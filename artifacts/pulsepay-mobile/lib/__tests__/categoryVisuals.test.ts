/**
 * Every category the server can send resolves to a real icon.
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THIS WAS INVISIBLE
 *
 * `categoryVisual` takes a `string` and falls back to the `other` visual for anything it does
 * not recognise. So a server key with no entry was not a compile error and not a crash — it was
 * a muted `more-horizontal` "…" glyph, which looks like a deliberate "miscellaneous" badge.
 *
 * Four of the server's ten keys had no entry, because the two files spell them differently:
 *
 *     server            this app
 *     subscriptions     subscription
 *     transfers         transfer
 *     card              cards
 *     income            funding
 *
 * The Money tab's Subscriptions row therefore showed a grey ellipsis while Airtime, Data and
 * Fees showed real icons — the three keys that happen to be spelled identically on both sides.
 */

import { describe, it, expect } from 'vitest';
import {
  categoryVisual,
  formatPercentage,
  SERVER_CATEGORY_KEYS,
} from '../transactionsLogic';

describe('server category keys all have a real icon', () => {
  const fallback = categoryVisual('a-key-that-does-not-exist');

  it('has a distinct fallback to compare against', () => {
    // Without this the assertions below could pass by the fallback happening to equal
    // everything — the check needs the "unknown" visual to be recognisable.
    expect(fallback.icon).toBe('more-horizontal');
  });

  it.each([...SERVER_CATEGORY_KEYS])('%s does not fall back to the placeholder', (key) => {
    const visual = categoryVisual(key);
    expect(visual.icon).not.toBe(fallback.icon);
  });

  it('resolves the four keys whose spelling differs between server and app', () => {
    // The actual bug, named. Each of these rendered the "…" placeholder.
    expect(categoryVisual('subscriptions').icon).toBe('repeat');
    expect(categoryVisual('transfers').icon).toBe('send');
    expect(categoryVisual('card').icon).toBe('credit-card');
    expect(categoryVisual('income').icon).toBe('plus-circle');
  });

  it('still resolves this app own keys, so the transactions list is unaffected', () => {
    // The alias map must not shadow the originals — the transactions list and the budget UI
    // pass the singular forms.
    expect(categoryVisual('subscription').icon).toBe('repeat');
    expect(categoryVisual('transfer').icon).toBe('send');
    expect(categoryVisual('cards').icon).toBe('credit-card');
    expect(categoryVisual('funding').icon).toBe('plus-circle');
  });

  it('still falls back for a key nobody knows', () => {
    /*
     * The fallback must survive. A key the server adds tomorrow should degrade to a neutral
     * badge, not crash the row — `<Feather name={undefined}>` silently draws nothing, which
     * would read as a broken image.
     */
    expect(categoryVisual('crypto_yield_farming').icon).toBe('more-horizontal');
  });
});

describe('formatPercentage', () => {
  it('shows one decimal only when it carries information', () => {
    /*
     * The server now sends one decimal so the rows stop visibly failing to add up — the
     * screenshot that prompted this read 73 + 15 + 10 + 3 = 101%. Rendering every value at one
     * decimal would trade that for "10.0%" everywhere, which is noise.
     */
    expect(formatPercentage(72.5)).toBe('72.5');
    expect(formatPercentage(10)).toBe('10');
    expect(formatPercentage(10.0)).toBe('10');
    expect(formatPercentage(2.54)).toBe('2.5');
  });

  it('does not render a stray decimal for a whole number after rounding', () => {
    expect(formatPercentage(14.999)).toBe('15');
  });

  it('survives a non-number rather than printing NaN%', () => {
    expect(formatPercentage(Number.NaN)).toBe('0');
    expect(formatPercentage(Number.POSITIVE_INFINITY)).toBe('0');
  });

  it('handles zero', () => {
    expect(formatPercentage(0)).toBe('0');
  });
});

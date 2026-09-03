import { describe, it, expect } from 'vitest';
import { categoryIcon, FALLBACK_CATEGORY_ICON } from '../supportCategoryIcons';

describe('categoryIcon', () => {
  it('maps the categories support actually receives', () => {
    expect(categoryIcon('kyc')).toBe('shield');
    expect(categoryIcon('cards')).toBe('credit-card');
    expect(categoryIcon('transfers')).toBe('send');
    expect(categoryIcon('wallet')).toBe('briefcase');
    expect(categoryIcon('bills')).toBe('zap');
    expect(categoryIcon('security')).toBe('lock');
  });

  it('matches the label when the id carries no meaning', () => {
    /*
     * The case the id-only version could not handle. Ids are a server contract, not a
     * description — an opaque one must still get the right icon.
     */
    expect(categoryIcon('cat_7', 'Cards & payments')).toBe('credit-card');
    expect(categoryIcon('c12', 'Verification (KYC)')).toBe('shield');
    expect(categoryIcon('x', 'I forgot my PIN')).toBe('lock');
  });

  it('is insensitive to punctuation, case and separators', () => {
    // "Verification (KYC)", "verification-kyc" and "KYC" are one category, three ways.
    expect(categoryIcon('verification-kyc')).toBe('shield');
    expect(categoryIcon('Verification (KYC)')).toBe('shield');
    expect(categoryIcon('VERIFICATION_KYC')).toBe('shield');
  });

  it('matches plural labels, which is how every real category is written', () => {
    /*
     * Regression. Written as `\bcard\b` the pattern does not match "Cards": the boundary
     * after "card" needs a non-word character and "s" is one. So the singular ids matched
     * and every human-written label — "Cards & payments", "Transfers", "Bills" — fell
     * through to the fallback, which is the entire category list quietly losing its icons.
     */
    expect(categoryIcon('cards')).toBe('credit-card');
    expect(categoryIcon('transfers')).toBe('send');
    expect(categoryIcon('bills')).toBe('zap');
    expect(categoryIcon('x', 'Transactions')).toBe('repeat');
    expect(categoryIcon('x', 'Account details')).toBe('user');
  });

  it('prefers the more specific noun when a label contains several', () => {
    /*
     * Ordering is load-bearing. "Card transaction failed" contains both "card" and
     * "transaction"; card is the specific one. If the broad terms drifted above the
     * narrow ones in the table this is the assertion that would catch it.
     */
    expect(categoryIcon('x', 'Card transaction failed')).toBe('credit-card');
  });

  it('falls back rather than rendering an empty tile', () => {
    /*
     * The whole reason this module can be safe: a server-driven taxonomy WILL grow past
     * what this build knows, and a category added tomorrow must not break the grid.
     */
    expect(categoryIcon('some_category_shipped_next_year')).toBe(FALLBACK_CATEGORY_ICON);
    expect(categoryIcon('')).toBe(FALLBACK_CATEGORY_ICON);
    expect(categoryIcon(null)).toBe(FALLBACK_CATEGORY_ICON);
    expect(categoryIcon(undefined)).toBe(FALLBACK_CATEGORY_ICON);
    expect(categoryIcon('!!!', '???')).toBe(FALLBACK_CATEGORY_ICON);
  });

  it('never returns an empty or whitespace glyph name', () => {
    // It goes straight into <Feather name={…}>, which draws nothing for a bad key.
    for (const probe of ['kyc', 'cards', 'unknown-thing', '', null]) {
      const glyph = categoryIcon(probe as string);
      expect(typeof glyph).toBe('string');
      expect(glyph.trim().length).toBeGreaterThan(0);
    }
  });
});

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
    expect(categoryIcon('cat_7', 'Cards & payments')).toBe('credit-card');
    expect(categoryIcon('c12', 'Verification (KYC)')).toBe('shield');
    expect(categoryIcon('x', 'I forgot my PIN')).toBe('lock');
  });

  it('is insensitive to punctuation, case and separators', () => {
    expect(categoryIcon('verification-kyc')).toBe('shield');
    expect(categoryIcon('Verification (KYC)')).toBe('shield');
    expect(categoryIcon('VERIFICATION_KYC')).toBe('shield');
  });

  it('matches plural labels, which is how every real category is written', () => {
    expect(categoryIcon('cards')).toBe('credit-card');
    expect(categoryIcon('transfers')).toBe('send');
    expect(categoryIcon('bills')).toBe('zap');
    expect(categoryIcon('x', 'Transactions')).toBe('repeat');
    expect(categoryIcon('x', 'Account details')).toBe('user');
  });

  it('prefers the more specific noun when a label contains several', () => {
    expect(categoryIcon('x', 'Card transaction failed')).toBe('credit-card');
  });

  it('falls back rather than rendering an empty tile', () => {
    expect(categoryIcon('some_category_shipped_next_year')).toBe(FALLBACK_CATEGORY_ICON);
    expect(categoryIcon('')).toBe(FALLBACK_CATEGORY_ICON);
    expect(categoryIcon(null)).toBe(FALLBACK_CATEGORY_ICON);
    expect(categoryIcon(undefined)).toBe(FALLBACK_CATEGORY_ICON);
    expect(categoryIcon('!!!', '???')).toBe(FALLBACK_CATEGORY_ICON);
  });

  it('never returns an empty or whitespace glyph name', () => {
    for (const probe of ['kyc', 'cards', 'unknown-thing', '', null]) {
      const glyph = categoryIcon(probe as string);
      expect(typeof glyph).toBe('string');
      expect(glyph.trim().length).toBeGreaterThan(0);
    }
  });
});

import { describe, it, expect } from 'vitest';
import {
  categoryVisual,
  formatPercentage,
  SERVER_CATEGORY_KEYS,
} from '../transactionsLogic';

describe('server category keys all have a real icon', () => {
  const fallback = categoryVisual('a-key-that-does-not-exist');

  it('has a distinct fallback to compare against', () => {
    expect(fallback.icon).toBe('more-horizontal');
  });

  it.each([...SERVER_CATEGORY_KEYS])('%s does not fall back to the placeholder', (key) => {
    const visual = categoryVisual(key);
    expect(visual.icon).not.toBe(fallback.icon);
  });

  it('resolves the four keys whose spelling differs between server and app', () => {
    expect(categoryVisual('subscriptions').icon).toBe('repeat');
    expect(categoryVisual('transfers').icon).toBe('send');
    expect(categoryVisual('card').icon).toBe('credit-card');
    expect(categoryVisual('income').icon).toBe('plus-circle');
  });

  it('still resolves this app own keys, so the transactions list is unaffected', () => {
    expect(categoryVisual('subscription').icon).toBe('repeat');
    expect(categoryVisual('transfer').icon).toBe('send');
    expect(categoryVisual('cards').icon).toBe('credit-card');
    expect(categoryVisual('funding').icon).toBe('plus-circle');
  });

  it('still falls back for a key nobody knows', () => {
    expect(categoryVisual('crypto_yield_farming').icon).toBe('more-horizontal');
  });
});

describe('formatPercentage', () => {
  it('shows one decimal only when it carries information', () => {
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

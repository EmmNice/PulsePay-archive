import { describe, it, expect } from 'vitest';
import {
  canonicalAmountLabel,
  groupAmountInput,
  parseAmountInput,
  sanitiseAmountInput,
} from '../amountInput';

describe('sanitiseAmountInput', () => {
  it('keeps plain digits', () => {
    expect(sanitiseAmountInput('100000')).toBe('100000');
  });

  it('strips the separators it emits, so a grouped value round-trips', () => {
    expect(sanitiseAmountInput('100,000')).toBe('100000');
    expect(sanitiseAmountInput('1,234,567.89')).toBe('1234567.89');
  });

  it('strips a pasted currency sign and spaces', () => {
    expect(sanitiseAmountInput('₦ 5,000')).toBe('5000');
    expect(sanitiseAmountInput('  2500  ')).toBe('2500');
  });

  it('clamps to two decimal places', () => {
    expect(sanitiseAmountInput('100.567')).toBe('100.56');
  });

  it('keeps only the first dot and does not discard the digits after a second', () => {
    expect(sanitiseAmountInput('1.2.3')).toBe('1.23');
  });

  it('preserves a trailing dot so decimals can still be typed', () => {
    expect(sanitiseAmountInput('100000.')).toBe('100000.');
  });

  it('strips leading zeros but keeps a lone zero', () => {
    expect(sanitiseAmountInput('007')).toBe('7');
    expect(sanitiseAmountInput('0.5')).toBe('0.5');
    expect(sanitiseAmountInput('0')).toBe('0');
  });

  it('is total — no input throws or yields a non-string', () => {
    expect(sanitiseAmountInput('')).toBe('');
    expect(sanitiseAmountInput(null)).toBe('');
    expect(sanitiseAmountInput(undefined)).toBe('');
    expect(sanitiseAmountInput('abc')).toBe('');
    expect(sanitiseAmountInput('-500')).toBe('500');
  });
});

describe('groupAmountInput', () => {
  it('groups thousands so five zeros are distinguishable from six', () => {
    expect(groupAmountInput('100000')).toBe('100,000');
    expect(groupAmountInput('1000000')).toBe('1,000,000');
  });

  it('leaves short numbers alone', () => {
    expect(groupAmountInput('999')).toBe('999');
    expect(groupAmountInput('1000')).toBe('1,000');
  });

  it('preserves a trailing dot and partial decimals exactly as typed', () => {
    expect(groupAmountInput('100000.')).toBe('100,000.');
    expect(groupAmountInput('100000.5')).toBe('100,000.5');
    expect(groupAmountInput('100000.50')).toBe('100,000.50');
  });

  it('handles empty input', () => {
    expect(groupAmountInput('')).toBe('');
    expect(groupAmountInput(null)).toBe('');
  });
});

describe('parseAmountInput', () => {
  it('returns the number to send', () => {
    expect(parseAmountInput('100000')).toBe(100000);
    expect(parseAmountInput('100,000.50')).toBe(100000.5);
  });

  it('returns null rather than 0 or NaN for nothing usable', () => {
    expect(parseAmountInput('')).toBeNull();
    expect(parseAmountInput('.')).toBeNull();
    expect(parseAmountInput('abc')).toBeNull();
    expect(parseAmountInput('0')).toBeNull();
    expect(parseAmountInput('0.00')).toBeNull();
  });

  it('never returns a negative, so a deposit cannot be a withdrawal', () => {
    expect(parseAmountInput('-500')).toBe(500);
  });
});

describe('canonicalAmountLabel', () => {
  it('renders the settled figure with both decimals', () => {
    expect(canonicalAmountLabel('100000')).toBe('₦100,000.00');
    expect(canonicalAmountLabel('5000')).toBe('₦5,000.00');
    expect(canonicalAmountLabel('100000.5')).toBe('₦100,000.50');
  });

  it('returns null with nothing typed, so no stuck ₦0.00 is drawn', () => {
    expect(canonicalAmountLabel('')).toBeNull();
    expect(canonicalAmountLabel('0')).toBeNull();
  });
});

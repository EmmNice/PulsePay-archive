import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatNaira, parseAmount } from '../formatMoney';

describe('a string amount is formatted, not passed through', () => {
  it('groups thousands in the string the API actually sends', () => {
    expect(formatNaira('19000.00')).toBe('₦19,000.00');
  });

  it('REGRESSION: String.toLocaleString silently ignores the options', () => {
    expect(('19000.00' as any).toLocaleString('en-NG', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })).toBe('19000.00');
    expect((19000).toLocaleString('en-NG', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })).toBe('19,000.00');
  });

  it('agrees with itself across string and number input', () => {
    for (const n of [0, 1, 999, 1000, 19000, 250000.5, 1234567.89]) {
      expect(formatNaira(String(n))).toBe(formatNaira(n));
    }
  });

  it.each([
    ['0', '₦0.00'],
    ['999', '₦999.00'],
    ['1000', '₦1,000.00'],
    ['19000.00', '₦19,000.00'],
    ['1000000', '₦1,000,000.00'],
    ['1234567.89', '₦1,234,567.89'],
  ])('formats %s as %s', (input, expected) => {
    expect(formatNaira(input)).toBe(expected);
  });

  it('always shows two decimal places', () => {
    expect(formatNaira('5')).toBe('₦5.00');
    expect(formatNaira('5.5')).toBe('₦5.50');
    expect(formatNaira(5.5)).toBe('₦5.50');
  });

  it('rounds rather than truncating a third decimal place', () => {
    expect(formatNaira('0.005')).toBe('₦0.01');
  });
});

describe('a bad value degrades to zero, never to NaN', () => {
  it.each([null, undefined, '', '   ', 'abc', NaN, Infinity])(
    'renders %s as ₦0.00',
    (input) => {
      expect(formatNaira(input as any)).toBe('₦0.00');
    },
  );

  it('handles a negative amount without losing the sign', () => {
    expect(formatNaira('-19000')).toBe('₦-19,000.00');
  });
});

describe('the type is honest about what the API sends', () => {
  const MOBILE = join(import.meta.dirname, '..', '..');

  it('declares Wallet.balance as string | number', () => {
    const types = readFileSync(join(MOBILE, 'lib', 'types.ts'), 'utf8');
    expect(types).toMatch(/balance:\s*string\s*\|\s*number/);
  });

  it('accepts both types at the formatting seam', () => {
    const fmt = readFileSync(join(MOBILE, 'lib', 'formatMoney.ts'), 'utf8');
    expect(fmt).toMatch(/formatNaira\(amount:\s*string\s*\|\s*number/);
    expect(fmt).toContain('Number.isFinite');
  });

  it('keeps the formatter importable from @/lib/api, so no call site had to change', () => {
    const api = readFileSync(join(MOBILE, 'lib', 'api.ts'), 'utf8');
    expect(api).toMatch(/export\s*\{[^}]*formatNaira[^}]*\}\s*from\s*'\.\/formatMoney'/);
  });

  it('keeps the formatter free of React Native, so it stays testable', () => {
    const fmt = readFileSync(join(MOBILE, 'lib', 'formatMoney.ts'), 'utf8');
    expect(fmt).not.toMatch(/^import\s/m);
  });

  it('BalanceCard accepts the string the wallet endpoint returns', () => {
    const card = readFileSync(join(MOBILE, 'components', 'BalanceCard.tsx'), 'utf8');
    expect(card).toMatch(/balance:\s*string\s*\|\s*number/);
  });

  it('the transfer form parses the balance instead of typeof-checking it', () => {
    const screen = readFileSync(join(MOBILE, 'app', 'send-external.tsx'), 'utf8');
    expect(screen).not.toMatch(/typeof\s+walletQ\.data\?\.balance\s*===\s*'number'\s*\?/);
    expect(screen).toContain('parseAmount(walletQ.data?.balance)');
  });
});

describe('parseAmount returns null, never NaN', () => {
  it('parses the numeric string the API sends', () => {
    expect(parseAmount('19000.00')).toBe(19000);
    expect(parseAmount(19000)).toBe(19000);
  });

  it.each([null, undefined, '', '   ', 'abc', NaN, Infinity])('returns null for %s', (input) => {
    expect(parseAmount(input as any)).toBeNull();
  });

  it('keeps zero as a real value, not as absent', () => {
    expect(parseAmount('0')).toBe(0);
    expect(parseAmount(0)).toBe(0);
  });
});

describe("'unknown' and 'zero' do not collapse into one another", () => {
  it("does not read a blank balance as a real balance of zero", () => {
    expect(parseAmount('')).toBeNull();
    expect(parseAmount('   ')).toBeNull();
    expect(parseAmount('0')).toBe(0);
  });

  it("formatNaira still shows a blank amount as ₦0.00, which is the display choice", () => {
    expect(formatNaira('')).toBe('₦0.00');
  });
});

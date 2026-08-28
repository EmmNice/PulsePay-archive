/**
 * Money is displayed with thousands separators, whatever type it arrives as.
 *
 * ## The defect
 *
 * The owner reported: "the amount on dash board please put comma for a better
 * understanding." The dashboard balance read ₦19000.00 while the transaction rows
 * immediately below it read ₦19,000.00.
 *
 * ## The root cause was a type lie, not a formatting bug
 *
 * `Wallet.balance` was declared `number`. The API serialises it from a PostgreSQL
 * `numeric` column, so it actually arrives as the STRING "19000.00".
 *
 * `String.prototype.toLocaleString` exists, accepts the same arguments, and
 * silently IGNORES them:
 *
 *   "19000.00".toLocaleString('en-NG', { minimumFractionDigits: 2 }) → "19000.00"
 *      19000.00.toLocaleString('en-NG', { minimumFractionDigits: 2 }) → "19,000.00"
 *
 * No error, no NaN, no warning — just an unformatted number. `TransactionItem`
 * happened to coerce with `Number()` before formatting, which is exactly why the
 * rows had commas and the balance did not: the two paths disagreed about the type,
 * and TypeScript could not see it because the declaration was wrong.
 *
 * Two things were fixed, and both are covered here: the type was made honest
 * (`string | number`), and the coercion was moved INTO the formatter so no future
 * call site can reintroduce this by forgetting to wrap in `Number()`.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
/*
 * From the pure module, not from `../api`.
 *
 * `api.ts` imports `react-native`, whose index.js uses Flow's `import typeof` syntax
 * and cannot be parsed by vitest — so importing the formatter through there fails
 * the whole suite at collection. That unreachability is why this defect was never
 * caught, so the formatter was moved out; `api.ts` re-exports it for call sites.
 */
import { formatNaira, parseAmount } from '../formatMoney';

describe('a string amount is formatted, not passed through', () => {
  it('groups thousands in the string the API actually sends', () => {
    // The exact reported value.
    expect(formatNaira('19000.00')).toBe('₦19,000.00');
  });

  it('REGRESSION: String.toLocaleString silently ignores the options', () => {
    // The mechanism of the bug, pinned. If formatNaira ever stops coercing, this is
    // what the customer sees again.
    expect(('19000.00' as any).toLocaleString('en-NG', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })).toBe('19000.00');
    // ...whereas the number does the right thing.
    expect((19000).toLocaleString('en-NG', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })).toBe('19,000.00');
  });

  it('agrees with itself across string and number input', () => {
    // The balance card and the transaction rows must never disagree about the same
    // amount, which is the visible form this defect took.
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
    // A money figure with a variable number of decimals reads as an estimate.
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
      // "₦NaN" where a balance should be is alarming out of all proportion to
      // whatever caused it. The wrongness is still visible as a zero.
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
    // Declaring it `number` is what hid this from the compiler. The wrong type did
    // not just fail to catch the bug — it actively asserted the bug was impossible.
    const types = readFileSync(join(MOBILE, 'lib', 'types.ts'), 'utf8');
    expect(types).toMatch(/balance:\s*string\s*\|\s*number/);
  });

  it('accepts both types at the formatting seam', () => {
    const fmt = readFileSync(join(MOBILE, 'lib', 'formatMoney.ts'), 'utf8');
    expect(fmt).toMatch(/formatNaira\(amount:\s*string\s*\|\s*number/);
    // Coerced inside the helper, so no call site can reintroduce this by
    // forgetting to wrap in Number().
    expect(fmt).toContain('Number.isFinite');
  });

  it('keeps the formatter importable from @/lib/api, so no call site had to change', () => {
    const api = readFileSync(join(MOBILE, 'lib', 'api.ts'), 'utf8');
    expect(api).toMatch(/export\s*\{[^}]*formatNaira[^}]*\}\s*from\s*'\.\/formatMoney'/);
  });

  it('keeps the formatter free of React Native, so it stays testable', () => {
    // The reason this defect survived: everything in api.ts is unreachable from a
    // test because vitest cannot parse react-native's Flow syntax. If an import
    // creeps back in here, this whole file stops being able to run.
    const fmt = readFileSync(join(MOBILE, 'lib', 'formatMoney.ts'), 'utf8');
    expect(fmt).not.toMatch(/^import\s/m);
  });

  it('BalanceCard accepts the string the wallet endpoint returns', () => {
    const card = readFileSync(join(MOBILE, 'components', 'BalanceCard.tsx'), 'utf8');
    expect(card).toMatch(/balance:\s*string\s*\|\s*number/);
  });

  it('the transfer form parses the balance instead of typeof-checking it', () => {
    /*
     * The same type lie, third instance, and this one was not cosmetic.
     *
     * `typeof walletQ.data?.balance === 'number'` was false for every customer,
     * because the value is a string — so `availableBalance` was permanently null,
     * which silently disabled BOTH the "Balance: …" hint and the client-side
     * "more than you have" check. The customer only discovered they were short
     * after entering their PIN.
     */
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
    /*
     * Null rather than NaN is the load-bearing part. NaN compares false against
     * everything, so a NaN balance silently PASSES an `amount > balance` check —
     * turning a disabled guard into a guard that actively approves the thing it
     * exists to refuse.
     */
    expect(parseAmount(input as any)).toBeNull();
  });

  it('keeps zero as a real value, not as absent', () => {
    // A zero balance is a fact about the account. Conflating it with "unknown"
    // would hide the "Balance: ₦0.00" hint from exactly the customer who needs it.
    expect(parseAmount('0')).toBe(0);
    expect(parseAmount(0)).toBe(0);
  });
});


describe("'unknown' and 'zero' do not collapse into one another", () => {
  it("does not read a blank balance as a real balance of zero", () => {
    /*
     * `Number('')` is 0, not NaN — a genuinely surprising piece of JavaScript, and
     * the reason this needs its own test. Without the blank check, an absent
     * balance parses as zero and `validateTransferAmount` then refuses every
     * amount as "more than you have", while the customer's money is sitting right
     * there in the account. Refusing valid transfers is the failure mode.
     */
    expect(parseAmount('')).toBeNull();
    expect(parseAmount('   ')).toBeNull();
    expect(parseAmount('0')).toBe(0);
  });

  it("formatNaira still shows a blank amount as ₦0.00, which is the display choice", () => {
    // Different function, different job. parseAmount feeds a COMPARISON and must
    // say "I do not know"; formatNaira feeds a SCREEN and must not render "₦NaN".
    expect(formatNaira('')).toBe('₦0.00');
  });
});

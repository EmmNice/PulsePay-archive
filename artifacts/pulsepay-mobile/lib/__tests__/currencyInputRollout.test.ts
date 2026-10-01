import fs from 'fs';
import path from 'path';

import { describe, it, expect } from 'vitest';

import { parseAmountInput, sanitiseAmountInput } from '@workspace/money-rules';

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const codeOf = (rel: string) =>
  read(rel)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');

const COMPONENT_SCREENS = [
  'app/airtime.tsx',
  'app/electricity.tsx',
  'app/send-internal.tsx',
  'app/card-detail.tsx',
  'app/vault-create.tsx',
  'app/vault-detail.tsx',
  'app/qr/request.tsx',
];

const NO_AMOUNT_SCREENS = ['app/subscriptions.tsx'];

const FORMATTER_SCREENS = ['app/add-money.tsx', 'app/send-external.tsx'];

describe('the subscriptions screen has no amount field to get wrong', () => {
  it.each(NO_AMOUNT_SCREENS)('%s collects no amount', (rel) => {
    const code = codeOf(rel);
    expect(code).not.toContain('<CurrencyInput');
    expect(code).not.toMatch(/buildCreatePayload/);
  });
});

describe('every amount screen uses the shared component', () => {
  it.each(COMPONENT_SCREENS)('%s renders CurrencyInput', (rel) => {
    const src = read(rel);
    expect(src).toContain("from '@/components/CurrencyInput'");
    expect(src).toContain('<CurrencyInput');
  });

  it.each([...COMPONENT_SCREENS, ...FORMATTER_SCREENS])(
    '%s does not hand-roll a sanitiser',
    (rel) => {
      const code = codeOf(rel);

      expect(code).not.toContain('[^0-9]');
      expect(code).not.toContain('[^0-9.]');
    },
  );

  it.each(FORMATTER_SCREENS)('%s still uses the shared formatter', (rel) => {
    const src = read(rel);
    expect(src).toContain('sanitiseAmountInput(');
    expect(src).toContain('groupAmountInput(');
  });

  it('no screen parses an amount with a bare comma strip any more', () => {
    for (const rel of [...COMPONENT_SCREENS, ...FORMATTER_SCREENS]) {
      expect(codeOf(rel)).not.toMatch(/Number\(\s*\w+\.replace\(\/,\/g/);
    }
  });
});

describe('the component owns the whole field, so callers cannot diverge', () => {
  const component = read('components/CurrencyInput.tsx');

  it('displays the grouped string while storing the clean one', () => {
    expect(component).toContain('value={groupAmountInput(value)}');
    expect(component).toContain('const clean = sanitiseAmountInput(raw)');
  });

  it('uses decimal-pad rather than numeric', () => {
    expect(component).toContain("keyboardType=\"decimal-pad\"");
    expect(component).not.toContain('keyboardType="numeric"');
  });

  it('announces the spelled-out amount as the accessible value', () => {
    expect(component).toContain('accessibilityValue={words');
  });
});

describe('a non-naira field never claims naira', () => {
  const component = read('components/CurrencyInput.tsx');

  it('suppresses the words preview outside NGN', () => {
    expect(component).toContain("showWords && currency === 'NGN'");
  });

  it('prefixes the right symbol', () => {
    expect(component).toContain("currency === 'USD' ? '$' : '₦'");
  });

  it('card-detail passes the card currency through rather than assuming naira', () => {
    const src = read('app/card-detail.tsx');
    expect(src).toContain("currency={isUsd ? 'USD' : 'NGN'}");
    expect(src).toContain('currency="USD"');
  });

  it('the naira screens do not pass a currency they do not need', () => {
    for (const rel of ['app/vault-create.tsx', 'app/vault-detail.tsx', 'app/qr/request.tsx']) {
      expect(codeOf(rel)).not.toContain('currency=');
    }
  });
});

describe('the sanitiser behaviour the screens now inherit', () => {
  it('accepts the formatted form the app itself prints', () => {
    expect(parseAmountInput(sanitiseAmountInput('₦4,500'))).toBe(4500);
  });

  it('refuses a second decimal point instead of silently truncating', () => {
    expect(sanitiseAmountInput('1.2.3')).toBe('1.23');
  });

  it('returns null rather than 0 for an empty field', () => {
    expect(parseAmountInput('')).toBeNull();
  });
});

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { detectNetwork, isCompleteNigerianMsisdn, localPrefix } from '@workspace/nigeria';

const MOBILE = join(__dirname, '..', '..');
const code = (p: string) =>
  readFileSync(join(MOBILE, p), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

const REPORTED = '90415728272';

describe('the reported number', () => {
  it('is eleven digits, which is why a length check let it through', () => {
    expect(REPORTED.replace(/\D/g, '')).toHaveLength(11);
    expect(REPORTED.replace(/\D/g, '').length >= 11).toBe(true);
    expect(REPORTED.length < 10).toBe(false);
  });

  it('is NOT a valid Nigerian mobile number', () => {
    expect(isCompleteNigerianMsisdn(REPORTED)).toBe(false);
  });

  it('still yields a plausible-looking Airtel prefix, which is the trap', () => {
    expect(localPrefix(REPORTED)).toBe('0904');
    expect(detectNetwork(REPORTED)).toBe('Airtel');
  });

  it('the number the customer probably meant IS valid', () => {
    expect(isCompleteNigerianMsisdn('09041572827')).toBe(true);
    expect(detectNetwork('09041572827')).toBe('Airtel');
  });
});

describe('the forms a customer might legitimately type still work', () => {
  it.each([
    ['08031234567', 'local with leading zero'],
    ['8031234567', 'local without the zero'],
    ['2348031234567', 'country code'],
    ['+2348031234567', 'country code with plus'],
    ['0803 123 4567', 'spaced'],
  ])('%s (%s)', (input) => {
    expect(isCompleteNigerianMsisdn(input)).toBe(true);
  });

  it.each([
    ['90415728272', 'the reported number'],
    ['080312345678', 'one digit too many'],
    ['0803123456', 'one digit too few'],
    ['', 'empty'],
  ])('rejects %s (%s)', (input) => {
    expect(isCompleteNigerianMsisdn(input)).toBe(false);
  });
});

describe('the purchase screens use the validator, not a digit count', () => {
  it('data-plans gates the catalogue query on validity', () => {
    const src = code('app/data-plans.tsx');
    expect(src).toMatch(/const phoneValid = isCompleteNigerianMsisdn\(phoneNumber\)/);
    expect(src, 'a bare length check is what shipped the bug').not.toMatch(
      /const phoneReady = digits\.length >= 11/,
    );
  });

  it('data-plans blames the number, not the provider', () => {
    const src = code('app/data-plans.tsx');
    expect(src).toMatch(/phoneLooksWrong/);
    expect(src).toMatch(/Check this number/);
  });

  it('both purchase validators refuse an invalid number before anything is sent', () => {
    for (const file of ['app/data-plans.tsx', 'app/airtime.tsx']) {
      const src = code(file);
      expect(src, `${file} must validate the MSISDN`).toMatch(
        /if \(!isCompleteNigerianMsisdn\(phoneNumber\)\)/,
      );
    }
  });

  it('airtime no longer accepts anything ten characters long', () => {
    const src = code('app/airtime.tsx');
    expect(src).not.toMatch(/phoneNumber\.length < 10/);
  });
});

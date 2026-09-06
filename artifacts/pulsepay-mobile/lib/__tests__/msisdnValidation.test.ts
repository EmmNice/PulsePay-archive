/**
 * A phone number the app accepted, mis-identified, and then blamed the provider for.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ## The report
 *
 * A customer typed `90415728272` into Buy Data. The screen showed:
 *
 *   - **"Airtel · detected from the number"**, confidently, and
 *   - **"Data plans unavailable — We could not load data bundles just now. Please try again
 *     shortly."**
 *
 * Both were wrong, and the second was actively harmful: it describes OUR provider being
 * unreachable and invites a retry. The number is simply not a Nigerian mobile number — eleven
 * digits with no leading `0` and no `234`, so its national part is eleven digits where every
 * Nigerian MSISDN has ten. No retry could ever have worked.
 *
 * ## Why it got that far
 *
 * `lib/nigeria` already exported `isCompleteNigerianMsisdn`, which encodes the correct rule.
 * **No screen used it.** Every gate in the app counted digits instead — `digits.length >= 11` on
 * the data screen, `phoneNumber.length < 10` on airtime — and eleven digits of nonsense passes
 * both.
 *
 * `localPrefix` then did exactly what it is designed to do and cannot be blamed: with no `0` or
 * `234` to strip it took the first three digits, prepended a zero, and produced `0904`, which is
 * a genuine Airtel range. Progressive detection while typing is a deliberate feature and is left
 * alone — the fix belongs at the gate that decides the number is finished.
 *
 * These are source-level assertions because the failure is a screen using the wrong predicate,
 * which no test of `lib/nigeria` in isolation can see: the library was right the whole time.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { detectNetwork, isCompleteNigerianMsisdn, localPrefix } from '@workspace/nigeria';

const MOBILE = join(__dirname, '..', '..');
const code = (p: string) =>
  readFileSync(join(MOBILE, p), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

/** The exact string from the report. */
const REPORTED = '90415728272';

describe('the reported number', () => {
  it('is eleven digits, which is why a length check let it through', () => {
    expect(REPORTED.replace(/\D/g, '')).toHaveLength(11);
    // The two gates that used to guard the purchase screens, both satisfied:
    expect(REPORTED.replace(/\D/g, '').length >= 11).toBe(true);
    expect(REPORTED.length < 10).toBe(false);
  });

  it('is NOT a valid Nigerian mobile number', () => {
    expect(isCompleteNigerianMsisdn(REPORTED)).toBe(false);
  });

  it('still yields a plausible-looking Airtel prefix, which is the trap', () => {
    /*
     * Pinned deliberately. This is not a bug in `localPrefix` — it is the reason a length check
     * was not enough, and if someone later "fixes" this to return null they should know that
     * progressive detection while typing depends on it being permissive.
     */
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
    /*
     * The important half. Suppressing the query is not enough on its own — without a branch that
     * names the real problem, an invalid number produces a silent screen or falls through to the
     * provider-outage panel, and the customer still has nothing to act on.
     */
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
    /*
     * Airtime mattered most: it has no catalogue step, so this validator was the last thing
     * between a mistyped number and a debit sent to the provider for a line that cannot exist.
     */
    const src = code('app/airtime.tsx');
    expect(src).not.toMatch(/phoneNumber\.length < 10/);
  });
});

/**
 * The typed-date mask and its calendar rules.
 *
 * The regression that started this: "Issue date" accepted `2000000`. The first
 * describe block is therefore about what the field will and will not hold, and the
 * "keystroke by keystroke" test is the one that matters most — it simulates real
 * typing and real backspacing rather than asserting on single calls, because the
 * failure mode of a hand-rolled date mask is always the caret getting stuck at a
 * separator, which only shows up in a sequence.
 *
 * The order is year / month / day throughout, matching the field and the API.
 */
import { describe, it, expect } from 'vitest';
import {
  DATE_INPUT_MAX_LENGTH,
  DATE_INPUT_PLACEHOLDER,
  DATE_OF_BIRTH_RULE,
  ID_EXPIRY_DATE_RULE,
  ID_ISSUE_DATE_RULE,
  formatDateInput,
  isCompleteDateInput,
  parseDateInput,
  toDateInputDisplay,
} from '../dateInput';

/** A fixed "today" so the future/past and age rules do not drift with the clock. */
const NOW = new Date(2026, 7, 18); // 18 August 2026, local time.

describe('the field asks for year first', () => {
  it('placeholders YYYY/MM/DD, not a day-first or dashed format', () => {
    expect(DATE_INPUT_PLACEHOLDER).toBe('YYYY/MM/DD');
    expect(DATE_INPUT_MAX_LENGTH).toBe('YYYY/MM/DD'.length);
  });
});

describe('formatDateInput', () => {
  it('inserts the slashes as digits arrive', () => {
    expect(formatDateInput('2')).toBe('2');
    expect(formatDateInput('2020')).toBe('2020');
    expect(formatDateInput('20200')).toBe('2020/0');
    expect(formatDateInput('202001')).toBe('2020/01');
    expect(formatDateInput('2020011')).toBe('2020/01/1');
    expect(formatDateInput('20200115')).toBe('2020/01/15');
  });

  it('never emits a trailing separator, which is what keeps backspace working', () => {
    // If four digits produced "2020/", deleting the slash would re-add it forever.
    expect(formatDateInput('2020')).toBe('2020');
    expect(formatDateInput('202001')).toBe('2020/01');
    expect(formatDateInput('2020/')).toBe('2020');
    expect(formatDateInput('2020/01/')).toBe('2020/01');
  });

  it('survives typing and backspacing over the separators', () => {
    // Type the date one digit at a time, exactly as onChangeText would deliver it.
    let field = '';
    for (const key of '20200115') {
      field = formatDateInput(field + key);
    }
    expect(field).toBe('2020/01/15');

    // Now backspace it all the way out. Each press must remove exactly one digit
    // and the loop must terminate — a stuck caret would show up as a value that
    // stops changing.
    const seen: string[] = [];
    while (field.length > 0) {
      const next = formatDateInput(field.slice(0, -1));
      expect(next).not.toBe(field); // no fixed point above empty
      field = next;
      seen.push(field);
    }
    expect(seen).toEqual(['2020/01/1', '2020/01', '2020/0', '2020', '202', '20', '2', '']);
  });

  it('is idempotent, so re-formatting a formatted value changes nothing', () => {
    for (const value of ['', '2', '2020', '2020/0', '2020/01', '2020/01/15']) {
      expect(formatDateInput(value)).toBe(formatDateInput(formatDateInput(value)));
    }
  });

  it('drops everything that is not a digit', () => {
    expect(formatDateInput('2020 01 15')).toBe('2020/01/15');
    expect(formatDateInput('abc2020def01ghi15')).toBe('2020/01/15');
    expect(formatDateInput('!!!')).toBe('');
  });

  it('turns a pasted ISO date straight into the display form', () => {
    // A happy consequence of matching the wire order: paste just works.
    expect(formatDateInput('2020-01-15')).toBe('2020/01/15');
  });

  it('caps the value at eight digits — this is the `2000000` regression', () => {
    // The reported defect: a long digit run sat in the field untouched.
    expect(formatDateInput('2000000')).toBe('2000/00/0');
    expect(formatDateInput('2000000000000')).toBe('2000/00/00');
    expect(formatDateInput('20200115999')).toBe('2020/01/15');
    expect(formatDateInput('999999999999').length).toBeLessThanOrEqual(DATE_INPUT_MAX_LENGTH);
  });

  it('tolerates null and undefined from a restored draft', () => {
    expect(formatDateInput(undefined as unknown as string)).toBe('');
    expect(formatDateInput(null as unknown as string)).toBe('');
  });
});

describe('isCompleteDateInput', () => {
  it('is true only for all eight digits', () => {
    expect(isCompleteDateInput('2020/01/15')).toBe(true);
    expect(isCompleteDateInput('2020/01/1')).toBe(false);
    expect(isCompleteDateInput('2020/01')).toBe(false);
    expect(isCompleteDateInput('')).toBe(false);
  });

  it('is false for a day-first value, which is not what this field holds', () => {
    expect(isCompleteDateInput('15/01/2020')).toBe(false);
  });
});

describe('toDateInputDisplay', () => {
  it('converts a stored ISO date to the displayed form', () => {
    expect(toDateInputDisplay('2020-01-15')).toBe('2020/01/15');
  });

  it('ignores a time component the server may have appended', () => {
    expect(toDateInputDisplay('2020-01-15T00:00:00Z')).toBe('2020/01/15');
  });

  it('round-trips a half-typed value from an interrupted draft', () => {
    expect(toDateInputDisplay('2020/01')).toBe('2020/01');
    expect(toDateInputDisplay('2020')).toBe('2020');
  });

  it('is empty for nothing stored', () => {
    expect(toDateInputDisplay(null)).toBe('');
    expect(toDateInputDisplay(undefined)).toBe('');
    expect(toDateInputDisplay('')).toBe('');
  });
});

describe('parseDateInput: shape', () => {
  it('converts a valid date to the ISO form the API is sent', () => {
    expect(parseDateInput('2020/01/15', {}, NOW)).toEqual({ ok: true, iso: '2020-01-15' });
  });

  it('keeps the zero padding rather than emitting 2020-3-5', () => {
    expect(parseDateInput('2020/03/05', {}, NOW)).toEqual({ ok: true, iso: '2020-03-05' });
  });

  it('asks for the format when the field is empty', () => {
    const result = parseDateInput('', { label: 'issue date' }, NOW);
    expect(result).toEqual({
      ok: false,
      error: `Enter the issue date as ${DATE_INPUT_PLACEHOLDER}.`,
    });
  });

  it('asks for the rest of the date rather than complaining about a partial one', () => {
    const result = parseDateInput('2020/01', { label: 'issue date' }, NOW);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('full issue date');
  });
});

describe('parseDateInput: real calendar dates', () => {
  it('rejects a month outside 01–12', () => {
    for (const value of ['2020/00/15', '2020/13/15', '2020/99/15']) {
      const result = parseDateInput(value, {}, NOW);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('month must be between 01 and 12');
    }
  });

  it('rejects a day the month does not have', () => {
    expect(parseDateInput('2020/04/31', {}, NOW).ok).toBe(false);
    expect(parseDateInput('2020/04/30', {}, NOW).ok).toBe(true);
    expect(parseDateInput('2020/04/00', {}, NOW).ok).toBe(false);
    expect(parseDateInput('2020/01/32', {}, NOW).ok).toBe(false);
  });

  it('says how many days the month has, so the customer knows what to change', () => {
    const result = parseDateInput('2020/04/31', {}, NOW);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('30 days');
  });

  it('handles February and leap years', () => {
    expect(parseDateInput('2020/02/29', {}, NOW).ok).toBe(true); // divisible by 4
    expect(parseDateInput('2021/02/29', {}, NOW).ok).toBe(false);
    expect(parseDateInput('2000/02/29', {}, NOW).ok).toBe(true); // 400-year rule
    expect(parseDateInput('1900/02/29', {}, NOW).ok).toBe(false); // 100-year rule
    expect(parseDateInput('2020/02/30', {}, NOW).ok).toBe(false);
  });

  it('rejects the mistyped run of digits that started this', () => {
    // `2000000` masks to `2000/00/0`, which is incomplete; the completed form
    // `2000/00/00` has a zero month.
    expect(parseDateInput(formatDateInput('2000000'), ID_ISSUE_DATE_RULE, NOW).ok).toBe(false);
    expect(parseDateInput(formatDateInput('20000000'), ID_ISSUE_DATE_RULE, NOW).ok).toBe(false);
  });

  it('rejects a year before the earliest allowed', () => {
    const result = parseDateInput('0020/01/15', { earliestYear: 1900 }, NOW);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('1900 or later');
  });
});

describe('parseDateInput: future and past', () => {
  it('rejects a future date when the rule forbids one', () => {
    const result = parseDateInput('2026/08/19', { notFuture: true, label: 'issue date' }, NOW);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('That issue date is in the future.');
  });

  it('accepts today as not being in the future', () => {
    expect(parseDateInput('2026/08/18', { notFuture: true }, NOW).ok).toBe(true);
  });

  it('rejects an expired document', () => {
    const result = parseDateInput('2026/08/17', ID_EXPIRY_DATE_RULE, NOW);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('That expiry date has already passed.');
  });

  it('accepts a document expiring today or later', () => {
    expect(parseDateInput('2026/08/18', ID_EXPIRY_DATE_RULE, NOW).ok).toBe(true);
    expect(parseDateInput('2030/01/01', ID_EXPIRY_DATE_RULE, NOW).ok).toBe(true);
  });

  it('compares whole dates, not just years', () => {
    // Same year, later month — a year-only comparison would wrongly allow this.
    expect(parseDateInput('2026/12/01', { notFuture: true }, NOW).ok).toBe(false);
    expect(parseDateInput('2026/07/01', { notFuture: true }, NOW).ok).toBe(true);
  });
});

describe('parseDateInput: date of birth', () => {
  it('accepts an adult', () => {
    expect(parseDateInput('1990/01/15', DATE_OF_BIRTH_RULE, NOW)).toEqual({
      ok: true,
      iso: '1990-01-15',
    });
  });

  it('rejects someone under 18', () => {
    const result = parseDateInput('2015/01/01', DATE_OF_BIRTH_RULE, NOW);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('at least 18');
  });

  it('counts the birthday itself, not just the year', () => {
    // Turns 18 on 2026/08/18 — the fixed "today". Allowed.
    expect(parseDateInput('2008/08/18', DATE_OF_BIRTH_RULE, NOW).ok).toBe(true);
    // Turns 18 the day after. Not yet.
    expect(parseDateInput('2008/08/19', DATE_OF_BIRTH_RULE, NOW).ok).toBe(false);
    // Birthday already passed this year.
    expect(parseDateInput('2008/08/17', DATE_OF_BIRTH_RULE, NOW).ok).toBe(true);
  });

  it('rejects an implausible age from a mistyped century', () => {
    expect(parseDateInput('1890/01/15', DATE_OF_BIRTH_RULE, NOW).ok).toBe(false);
  });

  it('rejects a birth date in the future', () => {
    expect(parseDateInput('2030/01/01', DATE_OF_BIRTH_RULE, NOW).ok).toBe(false);
  });
});

describe('the ISO output is what the server already accepts', () => {
  /*
   * `toPsbIdDate` and `toPsbDateOfBirth` both parse `yyyy-MM-dd`. Asserting the
   * exact shape here means a change to the mask cannot silently start sending a
   * format the provider adapter will reject at submit time — which is the failure
   * the customer originally hit.
   */
  it.each([
    ['2020/01/15', '2020-01-15'],
    ['1999/12/01', '1999-12-01'],
    ['2020/02/29', '2020-02-29'],
  ])('%s becomes %s', (typed, iso) => {
    const result = parseDateInput(typed, {}, NOW);
    expect(result).toEqual({ ok: true, iso });
    expect(iso).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('differs from the display only by the separator', () => {
    const typed = '2020/01/15';
    const result = parseDateInput(typed, {}, NOW);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.iso).toBe(typed.replace(/\//g, '-'));
  });
});

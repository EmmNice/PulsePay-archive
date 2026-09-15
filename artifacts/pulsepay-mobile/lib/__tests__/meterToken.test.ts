/**
 * The app must not put a placeholder on screen as if it were a meter token.
 *
 * The reported case, from a screenshot of the electricity success screen:
 *
 *     Your token
 *     Token: 0000-0000-0000-0000-0000 | BONUS: 0000-0000-0000-0000-0000
 *
 * The server had a filter for this and applied it to the `meter_token` column only, so the field the
 * success screen renders still carried the raw provider string. That is fixed on the server; this
 * module is the client-side gate, and it earns its place through two sources the server fix does not
 * reach: builds already installed on phones, and legacy notes whose token text is historical and
 * cannot be re-filtered where it was written.
 */
import { describe, it, expect } from 'vitest';

import { displayableMeterToken, isPlaceholderMeterToken } from '../meterToken';
import { receiptFieldsFromNote } from '../receiptFields';

const REPORTED = 'Token: 0000-0000-0000-0000-0000 | BONUS: 0000-0000-0000-0000-0000';

describe('displayableMeterToken', () => {
  it('shows nothing for the reported string', () => {
    expect(displayableMeterToken(REPORTED)).toBeNull();
  });

  it('shows nothing for a zeroed token in any grouping', () => {
    for (const raw of ['0000-0000-0000', '0000 0000 0000', '00000000000', '0']) {
      expect(displayableMeterToken(raw), raw).toBeNull();
    }
  });

  it('strips the provider label but keeps the digits exactly as issued', () => {
    /*
     * The grouping is the provider's and the customer types it into a keypad, so it is never
     * regrouped, spaced or truncated. Only the transport label comes off, because the value is
     * rendered under a heading that already says what it is.
     */
    expect(displayableMeterToken('Token : 1234-5678-9012-3456-7890')).toBe('1234-5678-9012-3456-7890');
    expect(displayableMeterToken('26362054405982757802')).toBe('26362054405982757802');
  });

  it('keeps a genuine bonus token', () => {
    // A bonus tariff issues two numbers and dropping one costs the customer units.
    expect(displayableMeterToken('Token: 1111-2222 | BONUS: 3333-4444')).toBe('1111-2222 | 3333-4444');
    expect(displayableMeterToken('1111-2222 | 3333-4444')).toBe('1111-2222 | 3333-4444');
  });

  it('drops a zeroed bonus beside a real token', () => {
    // Showing "Bonus: 0000-0000" would be the same untruth in a smaller font.
    expect(displayableMeterToken('Token: 1111-2222 | BONUS: 0000-0000')).toBe('1111-2222');
  });

  it('keeps a real token that merely contains long runs of zeros', () => {
    /*
     * The failure that would matter more than the one being fixed. Hiding a working token leaves
     * somebody who has paid unable to load electricity, so the rule stays narrow: only all-zero.
     */
    expect(displayableMeterToken('0000-1234-0000-5678')).toBe('0000-1234-0000-5678');
    expect(displayableMeterToken('1000-0000-0000-0000')).toBe('1000-0000-0000-0000');
  });

  it('returns null for nothing at all, without inventing a value', () => {
    for (const raw of [null, undefined, '', '   ']) {
      expect(displayableMeterToken(raw), String(raw)).toBeNull();
    }
  });
});

describe('isPlaceholderMeterToken', () => {
  it('matches the server rule: all-zero, or no digits at all', () => {
    expect(isPlaceholderMeterToken('0000-0000')).toBe(true);
    expect(isPlaceholderMeterToken('N/A')).toBe(true);
    expect(isPlaceholderMeterToken('')).toBe(true);
    expect(isPlaceholderMeterToken('0001')).toBe(false);
  });
});

describe('the receipt never shows a placeholder token', () => {
  const NOTE = 'Electricity Bill (IKEDC) for Meter: 04123456789';

  it('omits the Token row when the column holds a placeholder', () => {
    const rows = receiptFieldsFromNote(NOTE, { meterToken: '0000-0000-0000-0000-0000' });
    expect(rows.map((r) => r.label)).not.toContain('Token');
    // The rest of the receipt is unaffected — the payment still happened.
    expect(rows).toEqual([
      { label: 'Provider', value: 'IKEDC' },
      { label: 'Meter number', value: '04123456789' },
    ]);
  });

  it('omits it when a legacy note carries the placeholder instead', () => {
    /*
     * Rows written before `meter_token` existed keep the token inside the note. Those strings are
     * historical, so this is the only place they can be filtered.
     */
    const rows = receiptFieldsFromNote(`${NOTE}. Token: 0000-0000-0000`);
    expect(rows.map((r) => r.label)).not.toContain('Token');
  });

  it('still shows a real token from either source', () => {
    expect(receiptFieldsFromNote(NOTE, { meterToken: '1234-5678' })).toContainEqual({
      label: 'Token',
      value: '1234-5678',
    });
    expect(receiptFieldsFromNote(`${NOTE}. Token: 1234-5678`)).toContainEqual({
      label: 'Token',
      value: '1234-5678',
    });
  });

  it('shows a token with no note at all, and not a placeholder one', () => {
    expect(receiptFieldsFromNote(null, { meterToken: '1234-5678' })).toEqual([
      { label: 'Token', value: '1234-5678' },
    ]);
    expect(receiptFieldsFromNote(null, { meterToken: '0000-0000' })).toEqual([]);
  });
});

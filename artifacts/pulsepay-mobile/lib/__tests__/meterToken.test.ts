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
    expect(displayableMeterToken('Token : 1234-5678-9012-3456-7890')).toBe('1234-5678-9012-3456-7890');
    expect(displayableMeterToken('26362054405982757802')).toBe('26362054405982757802');
  });

  it('keeps a genuine bonus token', () => {
    expect(displayableMeterToken('Token: 1111-2222 | BONUS: 3333-4444')).toBe('1111-2222 | 3333-4444');
    expect(displayableMeterToken('1111-2222 | 3333-4444')).toBe('1111-2222 | 3333-4444');
  });

  it('drops a zeroed bonus beside a real token', () => {
    expect(displayableMeterToken('Token: 1111-2222 | BONUS: 0000-0000')).toBe('1111-2222');
  });

  it('keeps a real token that merely contains long runs of zeros', () => {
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
    expect(rows).toEqual([
      { label: 'Provider', value: 'IKEDC' },
      { label: 'Meter number', value: '04123456789' },
    ]);
  });

  it('omits it when a legacy note carries the placeholder instead', () => {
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

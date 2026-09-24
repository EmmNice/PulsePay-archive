import { describe, expect, it } from 'vitest';

import { receiptFieldsFromNote } from '../receiptFields';

const fields = (note: string | null | undefined, opts?: { meterToken?: string | null }) =>
  Object.fromEntries(receiptFieldsFromNote(note, opts).map((r) => [r.label, r.value]));

describe('airtime', () => {
  it('breaks out the network and the number, in full', () => {
    expect(fields('Airtime top-up (MTN) for 08012345678')).toEqual({
      Network: 'MTN',
      'Phone number': '08012345678',
    });
  });

  it('shows T2 rather than the stored 9mobile id', () => {
    expect(fields('Airtime top-up (9mobile) for 08091234567')).toEqual({
      Network: 'T2',
      'Phone number': '08091234567',
    });
  });

  it('handles the unhyphenated spelling', () => {
    expect(fields('Airtime topup (Glo) for 08051234567').Network).toBe('Glo');
  });
});

describe('data', () => {
  it('breaks out network, plan and number', () => {
    expect(fields('Data bundle (GLO 1.5GB · 30 days) for 08012345678')).toEqual({
      Network: 'Glo',
      'Data plan': '1.5GB · 30 days',
      'Phone number': '08012345678',
    });
  });

  it('keeps the plan whole rather than inventing size and validity fields', () => {
    expect(fields('Data bundle (MTN 1GB · 1 Day) for 09152482522')['Data plan']).toBe('1GB · 1 Day');
  });

  it('shows T2 for a 9mobile data purchase', () => {
    expect(fields('Data bundle (9mobile 2GB · 7 days) for 08091234567').Network).toBe('T2');
  });

  it('survives a note with only a network in the brackets', () => {
    expect(fields('Data bundle (Airtel) for 08021234567')).toEqual({
      Network: 'Airtel',
      'Phone number': '08021234567',
    });
  });
});

describe('electricity and cable', () => {
  it('breaks out the disco and the meter', () => {
    expect(fields('Electricity Bill (IKEDC) for Meter: 04123456789')).toEqual({
      Provider: 'IKEDC',
      'Meter number': '04123456789',
    });
  });

  it('breaks out the cable provider, package and smartcard', () => {
    expect(fields('DSTV (Compact) for IUC: 7012345678')).toEqual({
      Provider: 'DSTV',
      Package: 'Compact',
      'Smartcard number': '7012345678',
    });
  });

  it('does not print the token inside the meter number', () => {
    expect(
      fields('Electricity Bill (IKEJA) for Meter: 1111111111111. Token: 26362054405982757802'),
    ).toEqual({
      Provider: 'IKEJA',
      'Meter number': '1111111111111',
      Token: '26362054405982757802',
    });
  });

  it('prefers the token column over the one welded into the note', () => {
    expect(
      fields('Electricity Bill (IKEJA) for Meter: 1111111111111. Token: 111', {
        meterToken: '26362054405982757802',
      }).Token,
    ).toBe('26362054405982757802');
  });

  it('shows the token from the column when the note has none', () => {
    expect(
      fields('Electricity Bill (IKEJA) for Meter: 1111111111111', {
        meterToken: '26362054405982757802',
      }),
    ).toEqual({
      Provider: 'IKEJA',
      'Meter number': '1111111111111',
      Token: '26362054405982757802',
    });
  });

  it('omits the token row when there is no token', () => {
    expect(fields('Electricity Bill (IKEJA) for Meter: 1111111111111')).toEqual({
      Provider: 'IKEJA',
      'Meter number': '1111111111111',
    });
  });

  it('humanises a package slug instead of printing it raw', () => {
    expect(fields('DSTV (dstv-padi-n4-400) for IUC: 2222222222')).toEqual({
      Provider: 'DSTV',
      Package: 'DStv Padi',
      'Smartcard number': '2222222222',
    });
  });

  it('leaves a package that is already a name alone', () => {
    expect(fields('DSTV (Compact Plus) for IUC: 2222222222').Package).toBe('Compact Plus');
  });

  it('prints nothing for a note it cannot parse', () => {
    expect(fields('Reversal ref 12345 for ₦1,500.00')).toEqual({});
    expect(fields('Settlement to 9988776655')).toEqual({});
  });

  it('does not let the cable pattern swallow other notes', () => {
    expect(fields('Bank transfer to ADAEZE OKONKWO (0123456789) — rent')).toEqual({});
  });
});

describe('no generated narration reaches the customer', () => {
  it('prints nothing for a note that matches no pattern', () => {
    expect(fields('Something the routes have never produced')).toEqual({});
  });

  it('returns nothing at all for an empty note, rather than an empty row', () => {
    expect(receiptFieldsFromNote(null)).toEqual([]);
    expect(receiptFieldsFromNote(undefined)).toEqual([]);
    expect(receiptFieldsFromNote('')).toEqual([]);
    expect(receiptFieldsFromNote('   ')).toEqual([]);
  });

  it('never emits a row with an empty value', () => {
    for (const note of [
      'Airtime top-up () for ',
      'Data bundle () for ',
      'Airtime top-up (MTN) for ',
      'Data bundle (MTN 1GB) for',
    ]) {
      for (const row of receiptFieldsFromNote(note)) {
        expect(row.value.trim(), `${note} produced an empty ${row.label}`).not.toBe('');
      }
    }
  });
});

describe('the receipt builder uses it', () => {
  it('builds its rows from the parser', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const src = fs.readFileSync(
      path.join(__dirname, '..', 'receiptFromTransaction.ts'),
      'utf8',
    );
    expect(src).toMatch(/receiptFieldsFromNote\(sanitizeCustomerNote\(tx\.note\)/);
    expect(src).not.toMatch(/label: 'Note', value: tx\.note/);
    expect(src).toMatch(/meterToken: tx\.meterToken/);
  });

  it('and no screen composes receipt rows of its own any more', () => {
    for (const screen of ['transaction-detail.tsx', 'send-external.tsx', 'send-internal.tsx']) {
      const src = readScreen(screen);
      expect(src, screen).not.toMatch(/receiptFieldsFromNote/);
    }
  });
});

function readScreen(name: string): string {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require('node:fs') as typeof import('node:fs');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const path = require('node:path') as typeof import('node:path');
  return fs.readFileSync(path.join(__dirname, '..', '..', 'app', name), 'utf8');
}

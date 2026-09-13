/**
 * "the downloading of receipt is incomplete for data or airtime"
 *
 * A data receipt carried one row: `Note: Data bundle (GLO 1GB · 30 days) for 08012345678`.
 * Every fact was in it and none of it was usable — and the number that was topped up, which
 * is the entire point of the receipt, was the least prominent thing on it.
 *
 * The transactions table stores no structured detail for these purchases, so the fields are
 * recovered by parsing the note. The strings asserted here are the ones the purchase routes
 * actually build (routes.ts:1308 for airtime, :1423 for data), not invented examples — if a
 * route's format changes, these fail rather than the receipt quietly emptying out.
 */
import { describe, expect, it } from 'vitest';

import { receiptFieldsFromNote } from '../receiptFields';

/** Convenience: fields as a plain object, for readable assertions. */
const fields = (note: string | null | undefined, opts?: { meterToken?: string | null }) =>
  Object.fromEntries(receiptFieldsFromNote(note, opts).map((r) => [r.label, r.value]));

/*
 * ── WHY THE PHONE NUMBER IS MASKED HERE ──────────────────────────────────────
 *
 * These rows go on the RECEIPT, which is built to be shared — that is the whole point of the share
 * button. The number topped up is personal data about whoever holds that line, often not the person
 * the receipt is forwarded to, so only the last four digits are printed. The tail is what the customer
 * checks the receipt against, and it is enough for that.
 *
 * The in-app transaction detail is a different surface, behind the app's own authentication, and is not
 * masked in the same way for a bill: a customer confirming which line they credited needs the number.
 * Account numbers ARE masked on both, because the beneficiary's name already identifies the payee.
 */
describe('airtime', () => {
  it('breaks out the network and the number, masked to its last four', () => {
    expect(fields('Airtime top-up (MTN) for 08012345678')).toEqual({
      Network: 'MTN',
      'Phone number': '\u2022\u2022\u2022\u2022 5678',
    });
  });

  it('shows T2 rather than the stored 9mobile id', () => {
    /*
     * The route writes the network ID, and the id is `9mobile` because that is what the
     * purchase endpoint validates. The network is called T2. A receipt is the document a
     * customer keeps, so it carries the brand, not our wire value.
     */
    expect(fields('Airtime top-up (9mobile) for 08091234567')).toEqual({
      Network: 'T2',
      'Phone number': '\u2022\u2022\u2022\u2022 4567',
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
      'Phone number': '\u2022\u2022\u2022\u2022 5678',
    });
  });

  it('keeps the plan whole rather than inventing size and validity fields', () => {
    // "1GB · 1 Day" is how the customer chose it in the plan list. Splitting it further would
    // create a distinction the catalogue does not make.
    expect(fields('Data bundle (MTN 1GB · 1 Day) for 09152482522')['Data plan']).toBe('1GB · 1 Day');
  });

  it('shows T2 for a 9mobile data purchase', () => {
    expect(fields('Data bundle (9mobile 2GB · 7 days) for 08091234567').Network).toBe('T2');
  });

  it('survives a note with only a network in the brackets', () => {
    expect(fields('Data bundle (Airtel) for 08021234567')).toEqual({
      Network: 'Airtel',
      'Phone number': '\u2022\u2022\u2022\u2022 4567',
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

  /*
   * ── Reported from a real receipt ──────────────────────────────────────────
   *
   * The customer's electricity receipt showed:
   *
   *     Meter number    1111111111111. Token: 26362054405982757802
   *
   * one row, two numbers, and nothing to say where the meter stopped and the token started. The
   * cause was on the server (the token was appended to the note) and it is fixed there, but every
   * row already in the ledger has that shape, so the parser has to split it.
   */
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
    // Both present: the column is the structured value and wins. The note's copy is a fallback only.
    expect(
      fields('Electricity Bill (IKEJA) for Meter: 1111111111111. Token: 111', {
        meterToken: '26362054405982757802',
      }).Token,
    ).toBe('26362054405982757802');
  });

  it('shows the token from the column when the note has none', () => {
    // The shape every new purchase writes: a clean note, and the token in its own column.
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
    // A pending vend has no token yet, and a receipt must not print an empty labelled row.
    expect(fields('Electricity Bill (IKEJA) for Meter: 1111111111111')).toEqual({
      Provider: 'IKEJA',
      'Meter number': '1111111111111',
    });
  });

  /*
   * Also reported from a real receipt: the Package row read `dstv-padi-n4-400`, which is the
   * provider's catalogue slug, not a bouquet name.
   */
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

  it('masks an account-length number embedded in an unparsed note, but leaves short numbers and amounts', () => {
    // 7+ digits mask; a short reference and a comma/decimal amount are left alone.
    expect(fields('Reversal ref 12345 for ₦1,500.00')).toEqual({
      Details: 'Reversal ref 12345 for ₦1,500.00',
    });
    expect(fields('Settlement to 9988776655')).toEqual({
      Details: 'Settlement to \u2022\u2022\u2022\u2022 6655',
    });
  });

  it('does not let the cable pattern swallow other notes', () => {
    /*
     * Cable's provider is the first word with no leading label, so its pattern is anchored on
     * the trailing ` for IUC:`. Without that anchor it matches the opening of almost any note
     * — the same trap recorded in fin/categorise.ts. This is the assertion that holds it.
     */
    expect(fields('Bank transfer to ADAEZE OKONKWO (0123456789) — rent')).toEqual({
      // Still handed back as Details (the cable pattern must not claim it), but with the embedded
      // account number masked — a forwarded receipt should not carry a full destination account.
      Details: 'Bank transfer to ADAEZE OKONKWO (\u2022\u2022\u2022\u2022 6789) — rent',
    });
  });
});

describe('nothing is ever silently dropped', () => {
  it('hands an unrecognised note back under Details', () => {
    /*
     * The most important behaviour here. An unparsed note is still the only record of what a
     * payment was for; a parser that dropped what it could not read would make the receipt
     * worse than the single row it replaced, and would do it invisibly.
     */
    expect(fields('Something the routes have never produced')).toEqual({
      Details: 'Something the routes have never produced',
    });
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
    /*
     * Asserted against `lib/receiptFromTransaction.ts`, not `app/transaction-detail.tsx`.
     *
     * The description used to be composed inside that screen, because it was the only screen in the
     * product that could produce a receipt. It is not any more — the bill and transfer success
     * screens produce one too — so the composition moved into a shared builder they all call, and
     * this parser is wired in there. Pointing this test at the screen would now pass or fail on
     * where the code lives rather than on whether the narration is still broken into real fields.
     */
    const fs = await import('node:fs');
    const path = await import('node:path');
    const src = fs.readFileSync(
      path.join(__dirname, '..', 'receiptFromTransaction.ts'),
      'utf8',
    );
    /*
     * The note is sanitised before it is parsed into rows, so an internal parenthetical like
     * "(admin-approved)" never reaches a customer's receipt — see `lib/customerFacing.ts`. The
     * parser still receives the note; it just receives the customer-facing version of it.
     */
    expect(src).toMatch(/receiptFieldsFromNote\(sanitizeCustomerNote\(tx\.note\)/);
    // And the old buried single row is gone.
    expect(src).not.toMatch(/label: 'Note', value: tx\.note/);
    /*
     * The token column is passed alongside the note. Asserted because the fallback path — recovering
     * the token from inside the note — only exists for rows written before that column was
     * populated, and a caller that stopped passing it would silently start relying on the fallback
     * for every new purchase.
     */
    expect(src).toMatch(/meterToken: tx\.meterToken/);
  });

  it('and no screen composes receipt rows of its own any more', () => {
    // One receipt, wherever it is shared from. A screen building its own rows is how two PulsePay
    // documents for one payment end up disagreeing about which field holds the recipient.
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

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
 * ── WHAT IS MASKED ON A RECEIPT, AND WHAT IS NOT ─────────────────────────────
 *
 * Nothing here is masked, and that is the deliberate rule: a number the customer has to check
 * against the real world is printed in full.
 *
 * The phone number used to be masked to `•••• 5678`, argued as "the receipt is built to be shared,
 * and the line's owner is personal data". Two things were wrong with it.
 *
 * It broke the one job the document has. An airtime receipt exists to prove which number was
 * credited, and a masked tail cannot: every Nigerian network shares the same tail space, so
 * 0803…5678 and 0805…5678 print identically. A customer who mistyped one digit of eleven received a
 * receipt that looked correct. The meter and smartcard numbers below were never masked for exactly
 * this reason, so the policy was already inconsistent with itself.
 *
 * And the audience argument had it backwards. The person a receipt is shared with is the other party
 * to the payment — the beneficiary of a transfer, or the customer themselves for a top-up. They are
 * not a stranger the number needs hiding from; they are the one who needs it to agree.
 *
 * The distinction that IS kept is by SURFACE, not by field: the transaction detail row stays masked
 * (`maskAccountsInTransferNote`), because that screen is glanced at and screenshotted incidentally,
 * while opening the full receipt is a deliberate act to produce a shareable document. Same number,
 * two contexts, two rules.
 */
describe('airtime', () => {
  it('breaks out the network and the number, in full', () => {
    /*
     * IN FULL. Masking this to `•••• 5678` defeated the receipt's only purpose: every network
     * shares the same tail space, so 0803…5678 and 0805…5678 masked identically and a customer who
     * mistyped one digit got a receipt that looked right.
     */
    expect(fields('Airtime top-up (MTN) for 08012345678')).toEqual({
      Network: 'MTN',
      'Phone number': '08012345678',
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

  it('prints nothing for a note it cannot parse', () => {
    /*
     * These used to come back as a `Details` row carrying the note verbatim. No generated narration
     * reaches the customer now: everything such a sentence restates is already a field on the
     * receipt — the title, the counterparty rows, the amount, the date, the status.
     *
     * The masking question this test used to be about is therefore gone with it. There is no free
     * text left on the receipt to mask.
     */
    expect(fields('Reversal ref 12345 for ₦1,500.00')).toEqual({});
    expect(fields('Settlement to 9988776655')).toEqual({});
  });

  it('does not let the cable pattern swallow other notes', () => {
    /*
     * Cable's provider is the first word with no leading label, so its pattern is anchored on
     * the trailing ` for IUC:`. Without that anchor it matches the opening of almost any note
     * — the same trap recorded in fin/categorise.ts. This is the assertion that holds it.
     */
    /*
     * The assertion is that the CABLE pattern does not claim this note. It is checked as "no cable
     * fields" rather than "handed back as Details", because an unparsed note now yields nothing at
     * all — so a regression where cable swallowed it would show up as Provider/Package/Smartcard
     * rows appearing, which is exactly what this guards.
     */
    expect(fields('Bank transfer to ADAEZE OKONKWO (0123456789) — rent')).toEqual({});
  });
});

describe('no generated narration reaches the customer', () => {
  it('prints nothing for a note that matches no pattern', () => {
    /*
     * This asserted the opposite — that an unrecognised note was handed back under `Details`, under
     * a rule of "nothing is ever silently dropped", on the reasoning that the note is the only
     * record of what a payment was for.
     *
     * It is not the only record. The receipt states the title, the counterparty, the amount, the
     * date, the time and the status as their own fields; the note was a machine sentence repeating
     * those less legibly, and on a document the customer keeps and forwards, our internal phrasing
     * is not something they should have to read around.
     *
     * What the old rule was really protecting is a real risk, and it moved rather than vanished: a
     * note carrying something genuinely unique must get a PATTERN, not a dump. `VAULT` was added
     * with this change for exactly that reason — without it, dropping the note would have taken the
     * vault name with it. `parsedBillFields` is where the next one goes.
     */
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

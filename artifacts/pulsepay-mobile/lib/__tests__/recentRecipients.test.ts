/**
 * Recent numbers for the airtime and data screens.
 *
 * These chips are things a customer taps to spend money on a phone number, so the only failure
 * that really matters is offering the WRONG number — and the note is free text written by the
 * purchase routes, so the parser has to be narrow rather than helpful.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { recentRecipients, formatNgPhone, MAX_RECENT_RECIPIENTS } from '../recentRecipients';

const tx = (note: string | null) => ({ note, createdAt: '2026-09-01T10:00:00.000Z' });

describe('the notes the purchase routes actually write', () => {
  it('reads a data bundle note', () => {
    expect(recentRecipients([tx('Data bundle (MTN 1GB · 30 days) for 08012345678')])).toEqual([
      { phone: '08012345678', network: 'MTN' },
    ]);
  });

  it('reads an airtime note', () => {
    expect(recentRecipients([tx('Airtime top-up (GLO) for 09087654321')])).toEqual([
      { phone: '09087654321', network: 'GLO' },
    ]);
  });

  it('takes the network from the first token, so both note shapes work', () => {
    // Airtime writes `(MTN)`, data writes `(MTN 1GB · 30 days)`.
    const found = recentRecipients([
      tx('Data bundle (AIRTEL 500MB · 7 days) for 08112345678'),
      tx('Airtime top-up (9MOBILE) for 09012345678'),
    ]);
    expect(found.map((r) => r.network)).toEqual(['AIRTEL', '9MOBILE']);
  });

  it('handles a bundle whose bracket has no clean network token', () => {
    const found = recentRecipients([tx('Data bundle (· 30 days) for 08012345678')]);
    expect(found).toEqual([{ phone: '08012345678', network: null }]);
  });
});

describe('what it refuses to treat as a phone number', () => {
  it('ignores a transfer narration that happens to contain "for <digits>"', () => {
    /*
     * The assertion that matters most. Notes are free text, and a customer's own transfer
     * narration is under their control. An unanchored regex would put an arbitrary
     * eleven-digit string into a list of numbers to spend money on.
     */
    expect(recentRecipients([tx('Payment for 08012345678 rent')])).toEqual([]);
    expect(recentRecipients([tx('Transfer to Ada for 08012345678')])).toEqual([]);
  });

  it('ignores other purchase types that use the same phrasing', () => {
    // Electricity and cable write `for Meter: ...` / `for IUC: ...` — not phone numbers.
    expect(recentRecipients([tx('Electricity Bill (IKEDC) for Meter: 04123456789')])).toEqual([]);
    expect(recentRecipients([tx('DSTV (Compact) for IUC: 7012345678')])).toEqual([]);
  });

  it('requires exactly eleven digits', () => {
    expect(recentRecipients([tx('Airtime top-up (MTN) for 0801234567')])).toEqual([]);
    expect(recentRecipients([tx('Airtime top-up (MTN) for 080123456789')])).toEqual([]);
  });

  it('survives a missing or empty note', () => {
    expect(recentRecipients([tx(null), tx(''), tx('   ')])).toEqual([]);
    expect(recentRecipients(undefined)).toEqual([]);
    expect(recentRecipients([])).toEqual([]);
  });

  it('survives a transaction object with no note field at all', () => {
    expect(recentRecipients([{} as any])).toEqual([]);
  });
});

describe('recency and de-duplication', () => {
  it('keeps the caller\'s order, which is newest first', () => {
    // /api/transactions returns newest first; re-sorting on a nullable createdAt could put an
    // undated row at the top of a list whose whole value is recency.
    const found = recentRecipients([
      tx('Data bundle (MTN 1GB · 30 days) for 08011111111'),
      tx('Airtime top-up (GLO) for 08022222222'),
      tx('Data bundle (AIRTEL 2GB · 30 days) for 08033333333'),
    ]);
    expect(found.map((r) => r.phone)).toEqual(['08011111111', '08022222222', '08033333333']);
  });

  it('shows a repeated number once, with its most recent network', () => {
    /*
     * A ported line, or a number topped up on two networks by mistake. The newest purchase is
     * the better guess, and the same number twice in a four-chip row is a wasted slot.
     */
    const found = recentRecipients([
      tx('Data bundle (AIRTEL 1GB · 30 days) for 08012345678'),
      tx('Airtime top-up (MTN) for 08012345678'),
    ]);
    expect(found).toEqual([{ phone: '08012345678', network: 'AIRTEL' }]);
  });

  it('excludes the customer\'s own number, which is offered separately', () => {
    // Otherwise "My number" and a recent chip are the same tap, and a real second contact loses
    // its slot.
    const found = recentRecipients(
      [tx('Airtime top-up (MTN) for 08012345678'), tx('Airtime top-up (GLO) for 09087654321')],
      { exclude: '08012345678' },
    );
    expect(found.map((r) => r.phone)).toEqual(['09087654321']);
  });

  it('tolerates a formatted or prefixed own number when excluding', () => {
    const found = recentRecipients([tx('Airtime top-up (MTN) for 08012345678')], {
      exclude: '0801 234 5678',
    });
    expect(found).toEqual([]);
  });

  it('ignores an empty exclude rather than excluding everything', () => {
    expect(recentRecipients([tx('Airtime top-up (MTN) for 08012345678')], { exclude: null })).toHaveLength(1);
    expect(recentRecipients([tx('Airtime top-up (MTN) for 08012345678')], { exclude: '' })).toHaveLength(1);
  });

  it('caps the list, because scanning many chips is slower than typing', () => {
    const many = Array.from({ length: 20 }, (_, i) =>
      tx(`Airtime top-up (MTN) for 0801234${String(i).padStart(4, '0')}`),
    );
    expect(recentRecipients(many)).toHaveLength(MAX_RECENT_RECIPIENTS);
    expect(MAX_RECENT_RECIPIENTS).toBe(4);
    expect(recentRecipients(many, { limit: 2 })).toHaveLength(2);
  });

  it('stops scanning once it has enough, rather than parsing the whole history', () => {
    // A customer with a thousand transactions should not pay for a thousand regex runs to fill
    // four chips.
    const many = Array.from({ length: 500 }, (_, i) =>
      tx(`Airtime top-up (MTN) for 0801234${String(i).padStart(4, '0')}`),
    );
    expect(recentRecipients(many, { limit: 3 })).toHaveLength(3);
  });
});

describe('display formatting', () => {
  it('groups eleven digits so a wrong one is findable by eye', () => {
    expect(formatNgPhone('08012345678')).toBe('0801 234 5678');
  });

  it('leaves anything else alone rather than mangling it', () => {
    expect(formatNgPhone('0801234')).toBe('0801234');
    expect(formatNgPhone('')).toBe('');
  });

  it('formats an already-spaced number consistently', () => {
    expect(formatNgPhone('0801 234 5678')).toBe('0801 234 5678');
  });
});

describe('the note formats this parser depends on still exist', () => {
  const ROUTES = fs.readFileSync(
    path.join(process.cwd(), '../api-server/src/routes/routes.ts'),
    'utf8',
  );

  it('the data route still writes "Data bundle (...) for <phone>"', () => {
    /*
     * This parser is coupled to a string built on the server. If somebody rewords the note, the
     * chips silently go empty — no error, just a feature that stops existing. Asserting the
     * format here is what turns that into a failing test.
     */
    /*
     * The note grew a broadband branch, and for a MOBILE DATA purchase it still renders
     * byte-identically: `productLabel` is `input.network` and `destination` is
     * `input.phoneNumber` on that path, so the string this parser matches is unchanged.
     */
    expect(ROUTES).toContain('`${isBroadband ? "Broadband" : "Data bundle"} (${productLabel} ${resolved.plan.size} · ${resolved.plan.validity}) for ${destination}`');
  });

  it('a BROADBAND purchase deliberately contributes no recent number', () => {
    /*
     * Not an accident of wording — the reason the broadband branch says "Broadband" rather than
     * reusing "Data bundle". These chips are tapped to spend money on a PHONE LINE, and a Smile
     * account number is not one. Offering it here would put an unspendable identifier in front of
     * a customer buying mobile data, so the prefix anchor in RECOGNISED must keep excluding it.
     */
    expect(
      recentRecipients([{ note: 'Broadband (Smile 1GB · 1days) for 12345678901' }]),
    ).toEqual([]);
  });

  it('the airtime route still writes "Airtime top-up (...) for <phone>"', () => {
    expect(ROUTES).toMatch(/`Airtime top-up \(\$\{[^}]*\}\) for \$\{[^}]*\}`/);
  });
});

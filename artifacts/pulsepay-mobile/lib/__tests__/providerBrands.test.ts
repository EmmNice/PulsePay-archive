/**
 * The biller catalogue.
 *
 * ## Why this is tested rather than eyeballed
 *
 * Four screens each kept their own hand-written copy of this list, and they had already
 * drifted in ways a customer could see and we could not:
 *
 *   - `data-plans.tsx` labelled 9mobile **"T2"** — not a brand anybody in Nigeria recognises,
 *     shown on the screen where somebody picks who to send money to;
 *   - `cable.tsx` coloured GOtv `#E4003A`, which is a red. GOtv's brand is lime green, and
 *     that red is Airtel's.
 *
 * Neither is the kind of mistake a type checker can see, and both were sitting in production.
 * The catalogue is one source of truth now, and these are the properties that make it safe to
 * rely on.
 *
 * The most important test in the file is the last group: every id here must be an id the API
 * actually accepts. A tile for a biller the server refuses is worse than a missing one,
 * because the customer only discovers it after entering a meter number and an amount.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ALL_BRANDS,
  BROADBAND_BRANDS,
  CABLE_BRANDS,
  DISCO_BRANDS,
  NETWORK_BRANDS,
  brandFor,
  brandsOfKind,
  fallbackBrand,
  markFontSize,
} from '../providerBrands';

const read = (rel: string) => readFileSync(join(__dirname, '..', '..', rel), 'utf8');

describe('the catalogue is coherent', () => {
  it('has no duplicate ids', () => {
    const ids = ALL_BRANDS.map((b) => b.id.toLowerCase());
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('gives every brand a label, a mark and both colours', () => {
    for (const b of ALL_BRANDS) {
      expect(b.label.length, b.id).toBeGreaterThan(0);
      expect(b.mark.length, b.id).toBeGreaterThan(0);
      expect(b.bg, b.id).toMatch(/^#[0-9A-Fa-f]{6}$/);
      expect(b.fg, b.id).toMatch(/^#[0-9A-Fa-f]{6}$/);
    }
  });

  it('keeps every mark short enough to stay legible in a 40px tile', () => {
    // Six, not five: "airtel" is the brand's own wordmark and `markFontSize` already steps
    // down for anything past four characters. Shortening it to fit a rounder number would be
    // choosing the test over the brand.
    for (const b of ALL_BRANDS) expect(b.mark.length, `${b.id} mark "${b.mark}"`).toBeLessThanOrEqual(6);
  });

  it('gives every disco a coverage hint, because an acronym alone is not an answer', () => {
    // "IBEDC" tells somebody nothing about whether it is their disco. "Oyo, Ogun, Osun,
    // Kwara" does, and this screen is where they are about to pay a bill.
    for (const d of DISCO_BRANDS) expect(d.hint, d.id).toBeTruthy();
  });
});

describe('the two brand mistakes that shipped', () => {
  /*
   * ── This assertion used to be the opposite, and it was wrong ───────────────
   *
   * It read `never labels 9mobile "T2"` and required the label to be "9mobile", on the
   * assumption that a "T2" found in the screens was a bug. It was not: the network rebranded
   * to T2, and `airtime.tsx` and `data-plans.tsx` both said so in prose that was read past.
   *
   * Recorded rather than quietly flipped, because the failure mode is the interesting part —
   * an assumption was written into a test, which then protected the mistake from being noticed.
   * A test that pins a brand name has to be traceable to something other than what the author
   * expected to see.
   */
  it('labels 9mobile as T2, because that is the network\'s name now', () => {
    const nine = brandFor('9mobile');
    expect(nine).toBeTruthy();
    expect(nine!.label).toBe('T2');
    expect(nine!.mark).toBe('T2');
  });

  it('keeps the id "9mobile" while the label changes', () => {
    /*
     * The load-bearing half. The id is what the purchase endpoint and `detectNetwork()` use;
     * renaming it to match the brand would be a payment failure discovered only after the
     * customer has entered a number and an amount. Brand names change, wire values do not.
     */
    expect(brandFor('9mobile')!.id).toBe('9mobile');
    expect(NETWORK_BRANDS.map((b) => b.id)).toContain('9mobile');
    expect(NETWORK_BRANDS.map((b) => b.id)).not.toContain('T2');
  });

  it('gives T2 its own colour rather than 9mobile\'s old green', () => {
    // The rebrand is a colour change as well as a name change; keeping the green would leave a
    // customer looking for an orange tile.
    const t2 = brandFor('9mobile')!;
    const glo = brandFor('Glo')!;
    expect(t2.bg.toUpperCase()).not.toBe(glo.bg.toUpperCase());
    const r = parseInt(t2.bg.slice(1, 3), 16);
    const g = parseInt(t2.bg.slice(3, 5), 16);
    const b = parseInt(t2.bg.slice(5, 7), 16);
    // Orange: red dominant, green mid, blue low.
    expect(r).toBeGreaterThan(g);
    expect(g).toBeGreaterThan(b);
  });

  it('gives GOtv its green, not Airtel\'s red', () => {
    const gotv = brandFor('GOTV')!;
    const airtel = brandFor('Airtel')!;
    expect(gotv.bg.toUpperCase()).not.toBe(airtel.bg.toUpperCase());
    // Lime green: green channel dominant.
    const g = parseInt(gotv.bg.slice(3, 5), 16);
    const r = parseInt(gotv.bg.slice(1, 3), 16);
    expect(g).toBeGreaterThan(r);
  });

  it('no longer leaves the old per-screen copies in place', () => {
    for (const f of ['app/airtime.tsx', 'app/data-plans.tsx']) {
      const src = read(f);
      expect(src, `${f} should use the shared catalogue`).toContain('NETWORK_BRANDS');
      expect(src, `${f} still has a hardcoded colour list`).not.toMatch(/label: 'T2'/);
    }
    expect(read('app/cable.tsx')).toContain('CABLE_BRANDS');
    expect(read('app/electricity.tsx')).toContain('DISCO_BRANDS');
  });
});

describe('looking a biller up', () => {
  it('is case- and separator-insensitive', () => {
    // These ids arrive from three directions that do not agree: our own tap, detectNetwork()
    // from a phone prefix, and stored transactions from the API.
    for (const v of ['DSTV', 'dstv', 'DStv', 'd-stv', 'd stv']) {
      expect(brandFor(v)?.id, v).toBe('DSTV');
    }
    expect(brandFor('9MOBILE')?.id).toBe('9mobile');
  });

  it('returns null for nothing, rather than throwing', () => {
    for (const v of [null, undefined, '', '   ']) expect(brandFor(v)).toBeNull();
  });

  it('returns null for a biller we do not carry', () => {
    /*
     * Was `spectranet`, which we now DO carry — the grey `SPE` tile on the broadband screen was
     * this assertion passing. Swapped for a provider that is genuinely absent so the case is still
     * covered: Starlink is a real Nigerian ISP and deliberately not sold here.
     */
    expect(brandFor('starlink')).toBeNull();
  });

  it('carries the broadband providers, case- and separator-insensitively', () => {
    // The ids the broadband screen renders and `POST /api/data/topup` accepts as `provider`.
    expect(brandFor('Spectranet')?.id).toBe('Spectranet');
    expect(brandFor('spectranet')?.id).toBe('Spectranet');
    expect(brandFor('SMILE')?.id).toBe('Smile');
  });

  it('groups by kind', () => {
    expect(brandsOfKind('network')).toEqual(NETWORK_BRANDS);
    expect(brandsOfKind('cable')).toEqual(CABLE_BRANDS);
    expect(brandsOfKind('broadband')).toEqual(BROADBAND_BRANDS);
    expect(brandsOfKind('disco')).toEqual(DISCO_BRANDS);
  });
});

describe('the fallback', () => {
  it('always produces a drawable mark, so a row of tiles never has a hole', () => {
    // A gap in a row of marks is indistinguishable from a broken screen, on the screen where
    // a customer chooses who to pay.
    const f = fallbackBrand('Starlink');
    expect(f.mark).toBe('STA');
    expect(f.bg).toMatch(/^#[0-9A-Fa-f]{6}$/);
  });

  it('is no longer what the broadband screen renders', () => {
    /*
     * The point of the whole change. `fallbackBrand` is a floor, not a destination — a customer
     * seeing `SPE` on neutral slate is being told, accurately, that the app does not know who
     * Spectranet is. Both broadband providers must now resolve to a real brand.
     */
    for (const id of ['Smile', 'Spectranet']) {
      const brand = brandFor(id);
      expect(brand, id).not.toBeNull();
      expect(brand!.bg, id).not.toBe(fallbackBrand(id).bg);
      expect(brand!.mark, id).not.toBe(fallbackBrand(id).mark);
    }
  });

  it('copes with an id that has no letters at all', () => {
    expect(fallbackBrand('###').mark).toBe('?');
  });
});

describe('mark sizing', () => {
  it('scales a single character up and a long wordmark down', () => {
    expect(markFontSize('9', 40)).toBeGreaterThan(markFontSize('MTN', 40));
    expect(markFontSize('MTN', 40)).toBeGreaterThan(markFontSize('IBEDC', 40));
  });

  it('is proportional to the tile', () => {
    // Within a pixel: the result is rounded to a whole point size, so doubling the tile
    // cannot be expected to exactly double a rounded value.
    expect(Math.abs(markFontSize('MTN', 80) - markFontSize('MTN', 40) * 2)).toBeLessThanOrEqual(1);
  });
});

describe('the ids sent to the API are byte-for-byte what they were before', () => {
  /*
   * The load-bearing group, and the reason this refactor is safe.
   *
   * Centralising four hand-written lists is only worth doing if it changes nothing that
   * leaves the device. These ids are the wire values for `airtime/topup`, `data`, `cable` and
   * `electricity` — a "tidied" id (`ekedc` for `EKO`, lowercase `dstv` for `DSTV`) would be a
   * silent payment failure the customer only meets after entering a meter number and an
   * amount. So the exact strings the screens used before are pinned here.
   *
   * Note `Startimes` in mixed case: that is deliberately NOT normalised, because it is what
   * the API was already being sent.
   */
  it('mobile networks', () => {
    expect(NETWORK_BRANDS.map((b) => b.id)).toEqual(['MTN', 'Airtel', 'Glo', '9mobile']);
  });

  it('cable providers', () => {
    expect(CABLE_BRANDS.map((b) => b.id)).toEqual(['DSTV', 'GOTV', 'Startimes']);
  });

  it('electricity discos', () => {
    expect(DISCO_BRANDS.map((b) => b.id)).toEqual([
      'IKEJA',
      'EKO',
      'AEDC',
      'PHED',
      'KANO',
      'ENUGU',
      'IBEDC',
      'BEDC',
    ]);
  });

  it('broadband providers', () => {
    /*
     * Exactly `BROADBAND_PROVIDER_IDS`. A tidied spelling here would not break the tile — the
     * lookup is separator- and case-insensitive — but it WOULD stop matching the remote logo row,
     * which is keyed on the id verbatim.
     */
    expect(BROADBAND_BRANDS.map((b) => b.id)).toEqual(['Smile', 'Spectranet']);
  });

  it('carries no biller beyond the ones the screens already offered', () => {
    // Adding a disco or a network here without adding it to the API is how a tile appears for
    // something the server refuses. Growth needs a deliberate change to this number.
    // 4 networks + 3 cable + 2 broadband + 8 discos.
    expect(ALL_BRANDS.length).toBe(4 + 3 + 2 + 8);
  });
});

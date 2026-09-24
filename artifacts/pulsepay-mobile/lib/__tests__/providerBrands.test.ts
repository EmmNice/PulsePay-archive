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
    for (const b of ALL_BRANDS) expect(b.mark.length, `${b.id} mark "${b.mark}"`).toBeLessThanOrEqual(6);
  });

  it('gives every disco a coverage hint, because an acronym alone is not an answer', () => {
    for (const d of DISCO_BRANDS) expect(d.hint, d.id).toBeTruthy();
  });
});

describe('the two brand mistakes that shipped', () => {
  it('labels 9mobile as T2, because that is the network\'s name now', () => {
    const nine = brandFor('9mobile');
    expect(nine).toBeTruthy();
    expect(nine!.label).toBe('T2');
    expect(nine!.mark).toBe('T2');
  });

  it('keeps the id "9mobile" while the label changes', () => {
    expect(brandFor('9mobile')!.id).toBe('9mobile');
    expect(NETWORK_BRANDS.map((b) => b.id)).toContain('9mobile');
    expect(NETWORK_BRANDS.map((b) => b.id)).not.toContain('T2');
  });

  it('gives T2 its own colour rather than 9mobile\'s old green', () => {
    const t2 = brandFor('9mobile')!;
    const glo = brandFor('Glo')!;
    expect(t2.bg.toUpperCase()).not.toBe(glo.bg.toUpperCase());
    const r = parseInt(t2.bg.slice(1, 3), 16);
    const g = parseInt(t2.bg.slice(3, 5), 16);
    const b = parseInt(t2.bg.slice(5, 7), 16);
    expect(r).toBeGreaterThan(g);
    expect(g).toBeGreaterThan(b);
  });

  it('gives GOtv its green, not Airtel\'s red', () => {
    const gotv = brandFor('GOTV')!;
    const airtel = brandFor('Airtel')!;
    expect(gotv.bg.toUpperCase()).not.toBe(airtel.bg.toUpperCase());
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
    for (const v of ['DSTV', 'dstv', 'DStv', 'd-stv', 'd stv']) {
      expect(brandFor(v)?.id, v).toBe('DSTV');
    }
    expect(brandFor('9MOBILE')?.id).toBe('9mobile');
  });

  it('returns null for nothing, rather than throwing', () => {
    for (const v of [null, undefined, '', '   ']) expect(brandFor(v)).toBeNull();
  });

  it('returns null for a biller we do not carry', () => {
    expect(brandFor('starlink')).toBeNull();
  });

  it('carries the broadband providers, case- and separator-insensitively', () => {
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
    const f = fallbackBrand('Starlink');
    expect(f.mark).toBe('STA');
    expect(f.bg).toMatch(/^#[0-9A-Fa-f]{6}$/);
  });

  it('is no longer what the broadband screen renders', () => {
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
    expect(Math.abs(markFontSize('MTN', 80) - markFontSize('MTN', 40) * 2)).toBeLessThanOrEqual(1);
  });
});

describe('the ids sent to the API are byte-for-byte what they were before', () => {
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
    expect(BROADBAND_BRANDS.map((b) => b.id)).toEqual(['Smile', 'Spectranet']);
  });

  it('carries no biller beyond the ones the screens already offered', () => {
    expect(ALL_BRANDS.length).toBe(4 + 3 + 2 + 8);
  });
});

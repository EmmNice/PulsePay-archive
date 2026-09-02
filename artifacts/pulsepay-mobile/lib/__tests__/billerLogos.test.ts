/**
 * Biller logos are an enhancement, never a dependency.
 *
 * ## The invariant these tests protect
 *
 * `lib/providerBrands.ts` contains an argued decision AGAINST remote logos, and
 * the strongest part of that argument is that a payment screen showing blank
 * squares while images load is worse than one showing solid tiles. Adding logos
 * reverses the decision but must not discard the reasoning.
 *
 * So every function here fails toward "no logo", and `ProviderMark` renders the
 * drawn wordmark underneath rather than instead. The tests below are about the
 * degradation path, because that is the part that only shows up on a bad
 * connection — which is most connections, for most of these customers.
 */
import { describe, it, expect } from 'vitest';
import {
  indexBrands,
  labelFor,
  logoUrlFor,
  normaliseBillerId,
  LOGO_REQUEST_HEADERS,
  type RemoteBillerBrand,
} from '../billerLogos';

const brand = (over: Partial<RemoteBillerBrand> = {}): RemoteBillerBrand => ({
  id: 'MTN',
  kind: 'network',
  label: 'MTN',
  hint: null,
  logoUrl: 'https://cdn.brandfetch.io/domain/mtn.ng/w/400/h/400/fallback/lettermark/type/icon.png?c=abc',
  logoUrlDark: 'https://cdn.brandfetch.io/domain/mtn.ng/w/400/h/400/theme/dark/fallback/lettermark/type/icon.png?c=abc',
  mark: 'MTN',
  bg: '#FFCC00',
  fg: '#111111',
  ...over,
});

describe('looking a brand up', () => {
  it('finds it regardless of casing or separators', () => {
    /*
     * The ids are provider-facing strings with deliberate mixed casing —
     * `9mobile`, `Startimes`, `IKEJA`. A case difference between the database row
     * and the compiled-in catalogue must cost nothing.
     */
    const index = indexBrands([brand({ id: 'Startimes' })]);
    for (const probe of ['Startimes', 'STARTIMES', 'startimes', 'star-times', 'Star Times']) {
      expect(logoUrlFor(probe, index)).toBeTruthy();
    }
  });

  it('normalises to letters and digits only', () => {
    expect(normaliseBillerId('9mobile')).toBe('9mobile');
    expect(normaliseBillerId('Star-Times')).toBe('startimes');
    expect(normaliseBillerId('  IKEJA  ')).toBe('ikeja');
    expect(normaliseBillerId(null)).toBe('');
  });

  it('survives a malformed payload without throwing', () => {
    /*
     * The catalogue comes off the network. A shape we did not expect must cost a
     * logo, not a crash on a payment screen.
     */
    for (const bad of [null, undefined, [], [null], [{}], [{ id: null }] as any]) {
      expect(() => indexBrands(bad as any)).not.toThrow();
    }
    expect(indexBrands([{} as any]).size).toBe(0);
  });
});

describe('a logo URL is only used when it is safe to render', () => {
  it('returns the URL for a known brand', () => {
    const index = indexBrands([brand()]);
    expect(logoUrlFor('MTN', index)).toContain('cdn.brandfetch.io');
  });

  it('returns null for a brand the server does not know', () => {
    // The compiled-in catalogue still draws it. Absent logo, present tile.
    expect(logoUrlFor('SMILE', indexBrands([brand()]))).toBeNull();
  });

  it('refuses a non-https URL', () => {
    /*
     * Not pedantry about our own data. An http:// URL is blocked by App Transport
     * Security on iOS and by cleartext policy on modern Android, so it renders as a
     * blank tile that looks like a bug in this app rather than a bad row. Better to
     * decline it and draw the wordmark.
     */
    for (const url of [
      'http://cdn.brandfetch.io/mtn.png',
      '//cdn.brandfetch.io/mtn.png',
      'ftp://example.com/mtn.png',
      'data:image/png;base64,AAAA',
      'cdn.brandfetch.io/mtn.png',
    ]) {
      expect(logoUrlFor('MTN', indexBrands([brand({ logoUrl: url })]))).toBeNull();
    }
  });

  it('treats an absent, empty or whitespace URL as no logo', () => {
    for (const url of [null, '', '   ']) {
      expect(logoUrlFor('MTN', indexBrands([brand({ logoUrl: url as any })]))).toBeNull();
    }
  });
});

describe('labels can be corrected without an app release', () => {
  it('prefers the server label', () => {
    // The reason the catalogue moved into the database: 9mobile trading as T2 was
    // a store release to fix a word.
    const index = indexBrands([brand({ id: '9mobile', label: 'T2' })]);
    expect(labelFor('9mobile', index, '9mobile')).toBe('T2');
  });

  it('falls back to the built-in label when the server has nothing useful', () => {
    for (const label of [null, '', '  ']) {
      const index = indexBrands([brand({ id: '9mobile', label: label as any })]);
      expect(labelFor('9mobile', index, '9mobile')).toBe('9mobile');
    }
    expect(labelFor('SMILE', indexBrands([]), 'Smile')).toBe('Smile');
  });
});

describe('the Referer header', () => {
  it('is set, because React Native sends none and the CDN requires one', () => {
    /*
     * The single most likely cause of "logos work in the browser and not in the
     * app". Brandfetch's docs require a Referer on logo requests; RN's Image does
     * not send one.
     */
    expect(LOGO_REQUEST_HEADERS.Referer).toMatch(/^https:\/\//);
  });
});


describe('the theme decides which variant is used', () => {
  it('serves the dark mark on a dark theme', () => {
    /*
     * The variant is baked into the URL — the CDN has no "auto" — so this choice
     * cannot be made once on the server. A server that picked one would hand every
     * customer on the other theme a mark that vanishes into their background.
     */
    const index = indexBrands([brand()]);
    expect(logoUrlFor('MTN', index, 'dark')).toContain('theme/dark');
    expect(logoUrlFor('MTN', index, 'light')).not.toContain('theme/dark');
  });

  it('defaults to the light mark when no theme is given', () => {
    expect(logoUrlFor('MTN', indexBrands([brand()]))).not.toContain('theme/dark');
  });

  it('falls back to the light mark rather than showing nothing on a dark theme', () => {
    /*
     * A brand with no dark variant composed is ordinary — the server only fills it
     * in when it has a domain. A light mark on a dark screen is a cosmetic
     * compromise; no logo at all is a worse one.
     */
    const index = indexBrands([brand({ logoUrlDark: null })]);
    const url = logoUrlFor('MTN', index, 'dark');
    expect(url).toBeTruthy();
    expect(url).not.toContain('theme/dark');
  });

  it('still refuses a non-https dark variant', () => {
    // The ATS/cleartext rule applies to both variants, not just the default.
    const index = indexBrands([brand({ logoUrlDark: 'http://cdn.brandfetch.io/dark.png' })]);
    expect(logoUrlFor('MTN', index, 'dark')).toBeNull();
  });
});

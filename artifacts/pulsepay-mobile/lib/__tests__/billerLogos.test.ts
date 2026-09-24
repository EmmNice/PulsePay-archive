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
    expect(logoUrlFor('SMILE', indexBrands([brand()]))).toBeNull();
  });

  it('refuses a non-https URL', () => {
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
    expect(LOGO_REQUEST_HEADERS.Referer).toMatch(/^https:\/\//);
  });
});

describe('the theme decides which variant is used', () => {
  it('serves the dark mark on a dark theme', () => {
    const index = indexBrands([brand()]);
    expect(logoUrlFor('MTN', index, 'dark')).toContain('theme/dark');
    expect(logoUrlFor('MTN', index, 'light')).not.toContain('theme/dark');
  });

  it('defaults to the light mark when no theme is given', () => {
    expect(logoUrlFor('MTN', indexBrands([brand()]))).not.toContain('theme/dark');
  });

  it('falls back to the light mark rather than showing nothing on a dark theme', () => {
    const index = indexBrands([brand({ logoUrlDark: null })]);
    const url = logoUrlFor('MTN', index, 'dark');
    expect(url).toBeTruthy();
    expect(url).not.toContain('theme/dark');
  });

  it('still refuses a non-https dark variant', () => {
    const index = indexBrands([brand({ logoUrlDark: 'http://cdn.brandfetch.io/dark.png' })]);
    expect(logoUrlFor('MTN', index, 'dark')).toBeNull();
  });
});

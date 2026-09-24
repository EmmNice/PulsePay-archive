import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { pickDeviceModel } from '../deviceModelSource';
import { sanitiseDeviceModel } from '../securityLogic';

describe('pickDeviceModel on Android', () => {
  it('prepends the brand when the model is an opaque part number', () => {
    expect(pickDeviceModel('android', { Model: 'SM-A546E', Brand: 'samsung' })).toBe('Samsung SM-A546E');
  });

  it('also prepends it to a model that is already a human name', () => {
    expect(pickDeviceModel('android', { Model: 'Pixel 8 Pro', Brand: 'google' })).toBe(
      'Google Pixel 8 Pro',
    );
  });

  it('title-cases the brand, because Android reports it lowercase', () => {
    expect(pickDeviceModel('android', { Model: 'Note 12', Brand: 'xiaomi' })).toBe('Xiaomi Note 12');
  });

  it('does not repeat a brand the model already starts with, in any case', () => {
    expect(pickDeviceModel('android', { Model: 'Nokia G22', Brand: 'nokia' })).toBe('Nokia G22');
    expect(pickDeviceModel('android', { Model: 'infinix HOT 30', Brand: 'Infinix' })).toBe('infinix HOT 30');
  });

  it('falls back to Manufacturer when Brand is missing', () => {
    expect(pickDeviceModel('android', { Model: 'A11', Manufacturer: 'tecno' })).toBe('Tecno A11');
  });

  it('returns the model alone when neither brand nor manufacturer is reported', () => {
    expect(pickDeviceModel('android', { Model: 'Pixel 8' })).toBe('Pixel 8');
  });

  it('returns null when there is no model to report', () => {
    expect(pickDeviceModel('android', { Brand: 'google' })).toBeNull();
    expect(pickDeviceModel('android', { Model: '   ' })).toBeNull();
    expect(pickDeviceModel('android', {})).toBeNull();
    expect(pickDeviceModel('android', null)).toBeNull();
    expect(pickDeviceModel('android', undefined)).toBeNull();
  });

  it('ignores non-string constants without throwing', () => {
    expect(() => pickDeviceModel('android', { Model: 42, Brand: {} })).not.toThrow();
    expect(pickDeviceModel('android', { Model: 42, Brand: {} })).toBeNull();
  });
});

describe('pickDeviceModel on other platforms', () => {
  it('reports nothing on iOS, which does not expose a model', () => {
    expect(pickDeviceModel('ios', { interfaceIdiom: 'iPhone' })).toBeNull();
  });

  it('does not substitute interfaceIdiom, which cannot tell two iPhones apart', () => {
    expect(pickDeviceModel('ios', { interfaceIdiom: 'iPhone', Model: 'iPhone' })).toBeNull();
  });

  it('reports nothing on web', () => {
    expect(pickDeviceModel('web', {})).toBeNull();
  });
});

describe('what actually goes on the wire', () => {
  it('survives sanitisation for every realistic Android model', () => {
    const realDevices = [
      { Model: 'Pixel 8 Pro', Brand: 'google' },
      { Model: 'SM-A546E', Brand: 'samsung' },
      { Model: 'Redmi Note 12', Brand: 'Redmi' },
      { Model: 'moto g84 5G', Brand: 'motorola' },
      { Model: 'Infinix X6831', Brand: 'Infinix' },
      { Model: 'TECNO KJ5', Brand: 'TECNO' },
      { Model: 'itel A665L', Brand: 'itel' },
    ];
    for (const constants of realDevices) {
      const picked = pickDeviceModel('android', constants);
      expect(picked, JSON.stringify(constants)).toBeTruthy();
      expect(sanitiseDeviceModel(picked), JSON.stringify(constants)).toBe(picked);
    }
  });

  it('produces something short enough to survive the length cap', () => {
    for (const constants of [
      { Model: 'SM-A546E', Brand: 'samsung' },
      { Model: 'Redmi Note 12 Pro Plus 5G', Brand: 'Redmi' },
    ]) {
      const picked = pickDeviceModel('android', constants)!;
      expect(sanitiseDeviceModel(picked)).toBe(picked);
    }
  });
});

describe('api.ts wiring', () => {
  const src = readFileSync(join(import.meta.dirname, '..', 'api.ts'), 'utf8');

  it('sends the model as X-Device-Model', () => {
    expect(src).toContain("headers['X-Device-Model'] = model");
  });

  it('sanitises before sending, rather than trusting the platform string', () => {
    expect(src).toContain('sanitiseDeviceModel(');
    expect(src).toContain('pickDeviceModel(Platform.OS');
  });

  it('computes it once and caches it, including the unavailable case', () => {
    expect(src).toContain('let cachedDeviceModel: string | null | undefined = undefined');
    expect(src).toContain('if (cachedDeviceModel !== undefined) return cachedDeviceModel');
  });

  it('never lets a missing model break a request', () => {
    const fn = src.slice(src.indexOf('function thisDeviceModel'), src.indexOf('/**\n * A device id derived'));
    expect(fn).toContain('catch');
    expect(fn).toContain('cachedDeviceModel = null');
  });

  it('does not import expo-device', () => {
    expect(src).not.toContain('expo-device');
    const picker = readFileSync(join(import.meta.dirname, '..', 'deviceModelSource.ts'), 'utf8');
    expect(picker).not.toContain("from 'expo-device'");
    expect(picker).not.toContain('require("expo-device")');
  });
});

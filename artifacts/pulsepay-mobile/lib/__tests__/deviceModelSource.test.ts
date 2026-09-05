/**
 * Picking a device name from what React Native already knows.
 *
 * The point of `lib/deviceModelSource.ts` is that it needs NO native module: on Android
 * `Platform.constants` already carries Model / Brand / Manufacturer, and it comes from
 * `react-native`, which is in the shipped binary. So this feature reaches customers over
 * the air on the v22 APK instead of waiting for a build — which is why the picking logic
 * takes the constants as an argument rather than reading the bridge itself, so it can be
 * tested here.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { pickDeviceModel } from '../deviceModelSource';
import { sanitiseDeviceModel } from '../securityLogic';

describe('pickDeviceModel on Android', () => {
  it('prepends the brand when the model is an opaque part number', () => {
    /*
     * Samsung reports "SM-A546E", which a customer looking at a list of their own devices
     * will not recognise. "Samsung SM-A546E" at least identifies the phone in the room.
     */
    expect(pickDeviceModel('android', { Model: 'SM-A546E', Brand: 'samsung' })).toBe('Samsung SM-A546E');
  });

  it('also prepends it to a model that is already a human name', () => {
    /*
     * "Google Pixel 8 Pro" rather than "Pixel 8 Pro", and that is deliberate.
     *
     * The first version of this tried to be clever — prepend the brand only when the model
     * looks like a part number — and this test is what found the flaw: telling
     * "Pixel 8 Pro" apart from "SM-A546E" needs a heuristic about whether a string looks
     * like a marketing name, and that heuristic then has to be right for Tecno ("TECNO
     * KJ5"), itel ("itel A665L") and every vendor nobody has thought of.
     *
     * The simple rule is better here: prepend unless it would repeat itself. Every output
     * is truthful, the result is predictable from the inputs, and "Google Pixel 8 Pro" is
     * how Google markets the device anyway. Losing one redundant word is not worth a rule
     * that can be wrong.
     */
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
    /*
     * PlatformConstantsIOS has systemName, osVersion and interfaceIdiom — no model. Getting
     * one needs expo-device, which is not in the shipped binary; recorded in
     * DEFERRED_UNTIL_NATIVE_BUILD. No iOS binary has ever been built, so nobody is
     * currently affected.
     */
    expect(pickDeviceModel('ios', { interfaceIdiom: 'iPhone' })).toBeNull();
  });

  it('does not substitute interfaceIdiom, which cannot tell two iPhones apart', () => {
    // "iPhone" is true of every iPhone ever made. A label that looks specific and is not
    // is worse than the honest platform label.
    expect(pickDeviceModel('ios', { interfaceIdiom: 'iPhone', Model: 'iPhone' })).toBeNull();
  });

  it('reports nothing on web', () => {
    // A browser's user-agent genuinely says what it is, so the server-derived label is
    // already specific there.
    expect(pickDeviceModel('web', {})).toBeNull();
  });
});

describe('what actually goes on the wire', () => {
  it('survives sanitisation for every realistic Android model', () => {
    /*
     * The picker produces a RAW candidate and something else sanitises it. If a real model
     * were mangled by the sanitiser the feature would look broken on exactly the devices it
     * was built for, so the two are checked together rather than only apart.
     */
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
    /*
     * `apiFetch` runs on every request. `undefined` = not computed, `null` = computed and
     * unavailable — without that distinction a null would be recomputed on every request
     * for the whole life of an iOS or web session.
     */
    expect(src).toContain('let cachedDeviceModel: string | null | undefined = undefined');
    expect(src).toContain('if (cachedDeviceModel !== undefined) return cachedDeviceModel');
  });

  it('never lets a missing model break a request', () => {
    const fn = src.slice(src.indexOf('function thisDeviceModel'), src.indexOf('/**\n * A device id derived'));
    expect(fn).toContain('catch');
    expect(fn).toContain('cachedDeviceModel = null');
  });

  it('does not import expo-device', () => {
    // The whole reason this module exists. nativeBinaryContract.test.ts checks repo-wide;
    // this puts the failure next to the feature that would want it.
    expect(src).not.toContain('expo-device');
    const picker = readFileSync(join(import.meta.dirname, '..', 'deviceModelSource.ts'), 'utf8');
    expect(picker).not.toContain("from 'expo-device'");
    expect(picker).not.toContain('require("expo-device")');
  });
});

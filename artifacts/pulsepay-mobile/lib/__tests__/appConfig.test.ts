import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ExpoConfig } from 'expo/config';
import { describe, expect, it } from 'vitest';
import configFn, { apsEnvironmentFor, withNotificationMode } from '../../app.config';

type Plugins = NonNullable<ExpoConfig['plugins']>;

const EAS_JSON = JSON.parse(
  readFileSync(join(__dirname, '..', '..', 'eas.json'), 'utf8'),
) as { build: Record<string, unknown> };

const PROFILES = Object.keys(EAS_JSON.build);

const APP_JSON = JSON.parse(
  readFileSync(join(__dirname, '..', '..', 'app.json'), 'utf8'),
) as { expo: { extra?: { eas?: { projectId?: string } } } };

describe('the EAS project id', () => {
  it('is present in app.json where expo-constants will read it', () => {
    expect(
      APP_JSON.expo.extra?.eas?.projectId,
      'expo.extra.eas.projectId is missing — push tokens cannot be issued',
    ).toBeTruthy();
  });

  it('is a UUID, not a placeholder', () => {
    expect(APP_JSON.expo.extra!.eas!.projectId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it('survives the dynamic config, which is how the client receives it', () => {
    const resolved = configFn({
      config: APP_JSON.expo as never,
      projectRoot: join(__dirname, '..', '..'),
      staticConfigPath: join(__dirname, '..', '..', 'app.json'),
      packageJsonPath: join(__dirname, '..', '..', 'package.json'),
    });
    expect(
      (resolved as { extra?: { eas?: { projectId?: string } } }).extra?.eas?.projectId,
    ).toBe(APP_JSON.expo.extra!.eas!.projectId);
  });
});

describe('aps-environment per build profile', () => {
  it('covers every profile that exists in eas.json', () => {
    expect(PROFILES.length).toBeGreaterThan(0);
    for (const profile of PROFILES) {
      expect(['development', 'production'], profile).toContain(
        apsEnvironmentFor(profile),
      );
    }
  });

  it('gives development builds the sandbox entitlement', () => {
    expect(apsEnvironmentFor('development')).toBe('development');
    expect(apsEnvironmentFor('ios-simulator')).toBe('development');
  });

  it('gives the store build the production entitlement', () => {
    expect(apsEnvironmentFor('production')).toBe('production');
  });

  it('gives ad-hoc internal distribution the production entitlement', () => {
    expect(apsEnvironmentFor('preview')).toBe('production');
  });

  it('defaults to development when no profile is set', () => {
    expect(apsEnvironmentFor(undefined)).toBe('development');
    expect(apsEnvironmentFor('')).toBe('development');
  });

  it('treats an unrecognised profile as a distribution build', () => {
    expect(apsEnvironmentFor('staging')).toBe('production');
  });
});

describe('patching the plugin entry', () => {
  const base: Plugins = [
    'expo-font',
    ['expo-notifications', { icon: './x.png', color: '#D86552' }],
    ['expo-build-properties', { ios: { deploymentTarget: '15.1' } }],
  ];

  it('adds mode without disturbing the plugin list', () => {
    const result = withNotificationMode(base, 'production');

    expect(result).toHaveLength(3);
    expect(result[0]).toBe('expo-font');
    const [name, props] = result[1] as [string, Record<string, unknown>];
    expect(name).toBe('expo-notifications');
    expect(props.mode).toBe('production');
    expect(props.icon).toBe('./x.png');
    expect(props.color).toBe('#D86552');
    expect(result[2]).toEqual(base[2]);
  });

  it('overrides a mode set statically in app.json', () => {
    const result = withNotificationMode(
      [['expo-notifications', { mode: 'development' }]],
      'production',
    );
    const [, props] = result[0] as [string, Record<string, unknown>];
    expect(props.mode).toBe('production');
  });

  it('handles the plugin listed with no props at all', () => {
    const result = withNotificationMode(['expo-notifications'], 'production');
    const [name, props] = result[0] as [string, Record<string, unknown>];
    expect(name).toBe('expo-notifications');
    expect(props.mode).toBe('production');
  });

  it('refuses to continue when the plugin is missing', () => {
    expect(() => withNotificationMode(['expo-font'], 'production')).toThrow(
      /expo-notifications/,
    );
  });

  it('refuses to continue when there are no plugins at all', () => {
    expect(() => withNotificationMode(undefined, 'production')).toThrow(/plugins/);
  });
});

const EXPO = (
  JSON.parse(readFileSync(join(__dirname, '..', '..', 'app.json'), 'utf8')) as {
    expo: { android: { versionCode: number }; plugins: unknown[] };
  }
).expo;

describe('the Android APK is built for phones only', () => {
  it('registers the ABI-filter plugin', () => {
    expect(EXPO.plugins).toContain('./plugins/withAndroidAbiFilter');
  });

  it('rewrites the template default rather than appending beside it', async () => {
    const plugin = ((await import('../../plugins/withAndroidAbiFilter.js')) as unknown as {
      default: (config: unknown) => { mods: { android: { gradleProperties: Function } } };
      ANDROID_PHONE_ABIS: string;
    });
    const configured = plugin.default({ name: 'PulsePay', slug: 'pulsepay' });
    const mod = configured.mods.android.gradleProperties;

    const withTemplateDefault = await mod({
      modResults: [
        { type: 'property', key: 'newArchEnabled', value: 'true' },
        { type: 'property', key: 'reactNativeArchitectures', value: 'armeabi-v7a,arm64-v8a,x86,x86_64' },
      ],
      modRequest: {},
    });
    const abis = withTemplateDefault.modResults.filter(
      (i: { key?: string }) => i.key === 'reactNativeArchitectures',
    );
    expect(abis).toHaveLength(1);
    expect(abis[0].value).toBe('armeabi-v7a,arm64-v8a');
    expect(abis[0].value).not.toContain('x86');
    expect(withTemplateDefault.modResults[0]).toEqual({ type: 'property', key: 'newArchEnabled', value: 'true' });

    const withoutIt = await mod({ modResults: [], modRequest: {} });
    expect(withoutIt.modResults).toEqual([
      { type: 'property', key: 'reactNativeArchitectures', value: plugin.ANDROID_PHONE_ABIS },
    ]);
  });

  it('keeps the release signing plugin, which must run alongside it', () => {
    expect(EXPO.plugins).toContain('./plugins/withAndroidReleaseSigning');
  });
});

describe('the Android version code', () => {
  it('has moved past 1', () => {
    expect(EXPO.android.versionCode).toBeGreaterThan(1);
  });

  it('is an integer, because Android will not accept anything else', () => {
    expect(Number.isInteger(EXPO.android.versionCode)).toBe(true);
  });
});

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ExpoConfig } from 'expo/config';
import { describe, expect, it } from 'vitest';
import configFn, { apsEnvironmentFor, withNotificationMode } from '../../app.config';

type Plugins = NonNullable<ExpoConfig['plugins']>;

/**
 * The iOS push entitlement, which is invisible until Apple rejects an upload.
 *
 * `aps-environment` has to match the provisioning profile a build is signed with, and
 * the mapping is not the obvious one: ad-hoc is a DISTRIBUTION profile, so the `preview`
 * profile needs `production` exactly as the store build does. Reading "not the
 * production profile" as "development" is the natural mistake and it is wrong for two of
 * the four profiles.
 */

const EAS_JSON = JSON.parse(
  readFileSync(join(__dirname, '..', '..', 'eas.json'), 'utf8'),
) as { build: Record<string, unknown> };

const PROFILES = Object.keys(EAS_JSON.build);

const APP_JSON = JSON.parse(
  readFileSync(join(__dirname, '..', '..', 'app.json'), 'utf8'),
) as { expo: { extra?: { eas?: { projectId?: string } } } };

describe('the EAS project id', () => {
  /*
   * Without this, `getExpoPushTokenAsync` cannot issue a token and push does not work at
   * all — no error a customer would see, just a settings row that says the device could
   * not be registered.
   *
   * It has to live in app.json and be maintained by hand: `eas build:configure` refuses
   * to write it, because this project uses a dynamic config (app.config.ts). That makes
   * it exactly the kind of value a future edit could drop without noticing, so it is
   * pinned here rather than trusted.
   */
  it('is present in app.json where expo-constants will read it', () => {
    expect(
      APP_JSON.expo.extra?.eas?.projectId,
      'expo.extra.eas.projectId is missing — push tokens cannot be issued',
    ).toBeTruthy();
  });

  it('is a UUID, not a placeholder', () => {
    // A plausible-looking fake would point push at nothing, or at another account.
    expect(APP_JSON.expo.extra!.eas!.projectId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it('survives the dynamic config, which is how the client receives it', () => {
    /*
     * app.config.ts spreads app.json, so `extra` passes through — but a future edit that
     * rebuilt the returned object field by field would drop it silently. The client reads
     * `Constants.expoConfig.extra.eas.projectId`, populated from the `app.config` asset
     * that expo-constants generates during the native build.
     */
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
    // A profile added to eas.json and forgotten here would silently take the default.
    expect(PROFILES.length).toBeGreaterThan(0);
    for (const profile of PROFILES) {
      expect(['development', 'production'], profile).toContain(
        apsEnvironmentFor(profile),
      );
    }
  });

  it('gives development builds the sandbox entitlement', () => {
    expect(apsEnvironmentFor('development')).toBe('development');
    // Inert on a simulator, which is never issued a push token — but it must still be
    // the value a development provisioning profile expects.
    expect(apsEnvironmentFor('ios-simulator')).toBe('development');
  });

  it('gives the store build the production entitlement', () => {
    expect(apsEnvironmentFor('production')).toBe('production');
  });

  /*
   * The trap. `preview` distributes ad-hoc to internal testers, which is signed with a
   * distribution profile and therefore talks to production APNs. Shipping
   * `development` here means push silently never arrives for every internal tester,
   * and TestFlight refuses the upload outright.
   */
  it('gives ad-hoc internal distribution the production entitlement', () => {
    expect(apsEnvironmentFor('preview')).toBe('production');
  });

  it('defaults to development when no profile is set', () => {
    /*
     * A local `expo run:ios` uses a development provisioning profile. This is also the
     * safe failure direction: a development entitlement on a distribution build is
     * rejected loudly at upload, whereas a production entitlement on a local debug
     * build fails quietly with tokens no sandbox accepts.
     */
    expect(apsEnvironmentFor(undefined)).toBe('development');
    expect(apsEnvironmentFor('')).toBe('development');
  });

  it('treats an unrecognised profile as a distribution build', () => {
    // Erring towards production: a new profile is far more likely to be a release
    // channel than a debug one, and the wrong guess fails visibly.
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
    // Existing props survive.
    expect(props.icon).toBe('./x.png');
    expect(props.color).toBe('#D86552');
    // Other plugins untouched.
    expect(result[2]).toEqual(base[2]);
  });

  it('overrides a mode set statically in app.json', () => {
    // app.json must not be able to pin a value this file owns.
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

  /*
   * The reason this throws rather than appending or passing through. A silent no-op is
   * the exact failure the file exists to prevent: the build succeeds, the entitlement
   * stays at the plugin default, and nobody finds out until an upload is rejected.
   */
  it('refuses to continue when the plugin is missing', () => {
    expect(() => withNotificationMode(['expo-font'], 'production')).toThrow(
      /expo-notifications/,
    );
  });

  it('refuses to continue when there are no plugins at all', () => {
    expect(() => withNotificationMode(undefined, 'production')).toThrow(/plugins/);
  });
});


/**
 * The Android build's shape, as far as it is decided by configuration.
 *
 * Both facts below were established by downloading the shipped preview APK and inspecting
 * it: four `lib/<abi>/` folders and a 123 MB artifact, and `versionCode 1` on every build
 * that had ever been produced. Neither is visible from the source alone, which is why they
 * are pinned here — a config edit that reverted either would otherwise be invisible until
 * somebody's phone refused the download.
 */
const EXPO = (
  JSON.parse(readFileSync(join(__dirname, '..', '..', 'app.json'), 'utf8')) as {
    expo: { android: { versionCode: number }; plugins: unknown[] };
  }
).expo;

describe('the Android APK is built for phones only', () => {
  it('registers the ABI-filter plugin', () => {
    /*
     * Without it the template default applies and the APK carries x86 and x86_64 as well —
     * emulator architectures no customer device can execute. That doubled the download to
     * 123 MB, and a sideloaded APK that large arrives truncated often enough that "the app
     * refuses to open" becomes the normal outcome rather than an unlucky one.
     */
    expect(EXPO.plugins).toContain('./plugins/withAndroidAbiFilter');
  });

  it('rewrites the template default rather than appending beside it', async () => {
    /*
     * Exercises the mod itself, not just a constant: the template already ships a
     * `reactNativeArchitectures` line, so a plugin that pushed a second entry would leave
     * Gradle reading whichever it saw last — which is how this kind of fix silently does
     * nothing. (Verified end to end as well: `expo prebuild` writes
     * `reactNativeArchitectures=armeabi-v7a,arm64-v8a` into android/gradle.properties.)
     */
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
    // Untouched neighbours — this must not be a wholesale rewrite of the file.
    expect(withTemplateDefault.modResults[0]).toEqual({ type: 'property', key: 'newArchEnabled', value: 'true' });

    // And it still sets the value on a template that has no such line.
    const withoutIt = await mod({ modResults: [], modRequest: {} });
    expect(withoutIt.modResults).toEqual([
      { type: 'property', key: 'reactNativeArchitectures', value: plugin.ANDROID_PHONE_ABIS },
    ]);
  });

  it('keeps the release signing plugin, which must run alongside it', () => {
    // Both are withGradleProperties/withAppBuildGradle mods on the same generated project;
    // registering one and dropping the other has happened before in Expo projects.
    expect(EXPO.plugins).toContain('./plugins/withAndroidReleaseSigning');
  });
});

describe('the Android version code', () => {
  it('has moved past 1', () => {
    /*
     * Every build so far shipped versionCode 1. Android treats a same-versionCode APK as
     * the same build, so a phone holding an earlier copy has no reason to regard the new
     * download as an upgrade — and an install that appears to do nothing is one of the
     * ways "it will not open" gets reported.
     */
    expect(EXPO.android.versionCode).toBeGreaterThan(1);
  });

  it('is an integer, because Android will not accept anything else', () => {
    expect(Number.isInteger(EXPO.android.versionCode)).toBe(true);
  });
});

const { withGradleProperties } = require('expo/config-plugins');

/**
 * Build native code for real phones only.
 *
 * ## The problem this fixes
 *
 * The Expo template sets `reactNativeArchitectures=armeabi-v7a,arm64-v8a,x86,x86_64`, so
 * every APK carries four copies of every native library. Inspecting the last preview build
 * showed 26 `.so` files in each of the four `lib/<abi>/` folders and a 123 MB download.
 *
 * `x86` and `x86_64` exist for the Android emulator. No phone or tablet a customer owns
 * runs them — Intel-based Android devices stopped being made years before this app — so
 * roughly half of that download is code that cannot execute on the target device.
 *
 * That size is not merely wasteful, it is a distribution failure. A 123 MB sideloaded APK
 * downloaded over a Nigerian mobile connection is very likely to arrive truncated, and a
 * truncated APK does not report itself as truncated: the package installer rejects it with
 * "There was a problem parsing the package" or the file simply refuses to open, which is
 * indistinguishable to the person holding the phone from a corrupt build.
 *
 * ## Why a config plugin, and why this property
 *
 * `android/` is generated and gitignored — `expo prebuild` recreates it, so an edit to
 * `gradle.properties` there survives until the next prebuild and then vanishes silently.
 * The same reasoning as `withAndroidReleaseSigning.js`, next to this file.
 *
 * `reactNativeArchitectures` is the knob React Native's own Gradle plugin reads, so it
 * governs both the bundled JSC/Hermes libraries and every autolinked native module. Setting
 * `ndk.abiFilters` in `defaultConfig` instead would filter what is packaged while still
 * paying to build all four.
 *
 * ## Why not an ABI split
 *
 * Gradle can emit one APK per architecture, which would be smaller still (~35 MB each).
 * But EAS publishes a single artifact URL, and a split build produces several files with no
 * automatic choice between them — handing somebody a list of APKs and asking which CPU
 * their phone has is a worse outcome than one universal file that works everywhere. An
 * app-bundle build for Play does the per-device split properly; this is for direct install.
 */
const ANDROID_PHONE_ABIS = 'armeabi-v7a,arm64-v8a';

const withAndroidAbiFilter = (config) => {
  return withGradleProperties(config, (cfg) => {
    const properties = cfg.modResults;
    const existing = properties.find(
      (item) => item.type === 'property' && item.key === 'reactNativeArchitectures',
    );

    if (existing) {
      existing.value = ANDROID_PHONE_ABIS;
    } else {
      properties.push({
        type: 'property',
        key: 'reactNativeArchitectures',
        value: ANDROID_PHONE_ABIS,
      });
    }

    return cfg;
  });
};

module.exports = withAndroidAbiFilter;
module.exports.ANDROID_PHONE_ABIS = ANDROID_PHONE_ABIS;

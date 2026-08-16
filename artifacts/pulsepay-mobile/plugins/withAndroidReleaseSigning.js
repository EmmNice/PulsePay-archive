const { withAppBuildGradle } = require('expo/config-plugins');

/**
 * Sign release builds with the real upload key instead of the debug key.
 *
 * The Expo template ships `release { signingConfig signingConfigs.debug }` with a
 * comment telling you to fix it. Leaving it produces an APK that looks finished
 * and is not: Play rejects a debug-signed upload, and the debug keystore is a
 * publicly known password shipped in every React Native project, so anything
 * signed with it can be trivially re-signed by anyone.
 *
 * This is a config plugin rather than an edit to `android/app/build.gradle`
 * because `android/` is generated — it is gitignored and `expo prebuild`
 * recreates it, so a hand edit there survives exactly until the next prebuild and
 * then vanishes silently. Expressing it as a plugin makes the signing setup part
 * of the checked-in configuration.
 *
 * The credentials come from the environment, never from the repository:
 *
 *   PULSEPAY_ANDROID_KEYSTORE        absolute path to the .keystore
 *   PULSEPAY_ANDROID_KEYSTORE_PASSWORD
 *   PULSEPAY_ANDROID_KEY_ALIAS
 *   PULSEPAY_ANDROID_KEY_PASSWORD
 *
 * When they are absent the plugin does nothing and release builds keep the debug
 * signing config. That is deliberate: a developer who wants to check that a
 * release build compiles should not need production keys, and failing the build
 * instead would make the keys a prerequisite for ordinary local work. The upload
 * itself is what must be gated on real signing, and that happens in CI where the
 * variables are set.
 */
const withAndroidReleaseSigning = (config) => {
  return withAppBuildGradle(config, (cfg) => {
    const keystorePath = process.env.PULSEPAY_ANDROID_KEYSTORE;
    const storePassword = process.env.PULSEPAY_ANDROID_KEYSTORE_PASSWORD;
    const keyAlias = process.env.PULSEPAY_ANDROID_KEY_ALIAS;
    const keyPassword = process.env.PULSEPAY_ANDROID_KEY_PASSWORD;

    if (!keystorePath || !storePassword || !keyAlias || !keyPassword) {
      return cfg;
    }

    let gradle = cfg.modResults.contents;

    // Add a `release` signing config next to the template's `debug` one.
    if (!gradle.includes('signingConfigs.release')) {
      gradle = gradle.replace(
        /signingConfigs \{\s*\n(\s*)debug \{/,
        (match, indent) =>
          `signingConfigs {\n${indent}release {\n` +
          `${indent}    storeFile file(System.getenv("PULSEPAY_ANDROID_KEYSTORE"))\n` +
          `${indent}    storePassword System.getenv("PULSEPAY_ANDROID_KEYSTORE_PASSWORD")\n` +
          `${indent}    keyAlias System.getenv("PULSEPAY_ANDROID_KEY_ALIAS")\n` +
          `${indent}    keyPassword System.getenv("PULSEPAY_ANDROID_KEY_PASSWORD")\n` +
          // Both signing schemes: v2 is what modern Android verifies, v1 is
          // still needed for API < 24 devices reading the APK as a jar.
          `${indent}    enableV1Signing true\n` +
          `${indent}    enableV2Signing true\n` +
          `${indent}}\n${indent}debug {`,
      );
    }

    // Point the release build type at it.
    gradle = gradle.replace(
      /(release \{\s*\n\s*\/\/[^\n]*\n\s*\/\/[^\n]*\n\s*)signingConfig signingConfigs\.debug/,
      '$1signingConfig signingConfigs.release',
    );
    // Fallback for a template without the two comment lines above the assignment.
    gradle = gradle.replace(
      /(buildTypes \{[\s\S]*?release \{[\s\S]*?)signingConfig signingConfigs\.debug/,
      '$1signingConfig signingConfigs.release',
    );

    cfg.modResults.contents = gradle;
    return cfg;
  });
};

module.exports = withAndroidReleaseSigning;

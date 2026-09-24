const { withAppBuildGradle } = require('expo/config-plugins');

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

    if (!gradle.includes('signingConfigs.release')) {
      gradle = gradle.replace(
        /signingConfigs \{\s*\n(\s*)debug \{/,
        (match, indent) =>
          `signingConfigs {\n${indent}release {\n` +
          `${indent}    storeFile file(System.getenv("PULSEPAY_ANDROID_KEYSTORE"))\n` +
          `${indent}    storePassword System.getenv("PULSEPAY_ANDROID_KEYSTORE_PASSWORD")\n` +
          `${indent}    keyAlias System.getenv("PULSEPAY_ANDROID_KEY_ALIAS")\n` +
          `${indent}    keyPassword System.getenv("PULSEPAY_ANDROID_KEY_PASSWORD")\n` +
          `${indent}    enableV1Signing true\n` +
          `${indent}    enableV2Signing true\n` +
          `${indent}}\n${indent}debug {`,
      );
    }

    gradle = gradle.replace(
      /(release \{\s*\n\s*\/\/[^\n]*\n\s*\/\/[^\n]*\n\s*)signingConfig signingConfigs\.debug/,
      '$1signingConfig signingConfigs.release',
    );
    gradle = gradle.replace(
      /(buildTypes \{[\s\S]*?release \{[\s\S]*?)signingConfig signingConfigs\.debug/,
      '$1signingConfig signingConfigs.release',
    );

    cfg.modResults.contents = gradle;
    return cfg;
  });
};

module.exports = withAndroidReleaseSigning;

const { withGradleProperties } = require('expo/config-plugins');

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

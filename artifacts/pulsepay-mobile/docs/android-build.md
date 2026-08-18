# Building the Android app

This file is the local Gradle toolchain: JDK pin, SDK packages, what a debug APK
does and does not prove, signing, and why there is no emulator here. For EAS
profiles, the iOS side, credentials and the deep-link association files, see
[`building.md`](./building.md).

The `android/` directory is generated and gitignored. `expo prebuild` recreates it
from `app.json`, so never edit it by hand — changes there survive until the next
prebuild and then disappear. Native configuration belongs in `app.json` or in a
config plugin under `plugins/`.

## Toolchain

| Component | Version | Notes |
|---|---|---|
| JDK | **17** | Not 21 or 25. The Android Gradle Plugin used by Expo SDK 54 rejects newer JDKs, and the error it prints points at Gradle rather than the JDK. |
| Android SDK Platform | 36 | |
| Build tools | 36.0.0 | |
| NDK | 27.1.12297006 | Required by `react-native-reanimated` and `react-native-screens`. |
| compileSdk / targetSdk | 36 | Pinned in `app.json` via `expo-build-properties`. |
| minSdk | 24 | |

```bash
export ANDROID_HOME=/path/to/android-sdk
export JAVA_HOME=/path/to/jdk-17
sdkmanager --install "platform-tools" "platforms;android-36" \
  "build-tools;36.0.0" "ndk;27.1.12297006"
```

## Builds

```bash
pnpm exec expo prebuild --platform android --no-install
cd android

./gradlew assembleDebug     # ~10 min cold
./gradlew assembleRelease   # ~8 min cold
```

### A debug APK does not contain your JavaScript

This matters more than it sounds. `assembleDebug` produces an APK that loads the
JS bundle from a running Metro server, so it will build successfully even when the
JavaScript is completely broken — a missing Babel preset, a syntax error, a module
Hermes cannot compile. A green `assembleDebug` proves the **native** side is sound
and nothing else.

`assembleRelease` runs Metro and compiles the result to Hermes bytecode, so it is
the build that actually validates the app. Two failures found this way that
`assembleDebug` and `tsc` both reported as fine:

- `babel-preset-expo` was referenced by `babel.config.js` but never declared as a
  dependency. Under pnpm's strict module isolation it was unresolvable.
- `babel-preset-expo` at the wrong major (57 against Expo SDK 54) did not
  transpile ES private class fields, and Hermes rejected React Native's own
  `DOMRectReadOnly`.

So: run a release build before claiming a change works on Android.

To confirm the JS really is inside the artifact:

```bash
unzip -l app/build/outputs/apk/release/app-release.apk | grep index.android.bundle
```

## Signing

Release builds are signed by the `plugins/withAndroidReleaseSigning.js` config
plugin, which reads four environment variables:

```
PULSEPAY_ANDROID_KEYSTORE            absolute path to the .keystore
PULSEPAY_ANDROID_KEYSTORE_PASSWORD
PULSEPAY_ANDROID_KEY_ALIAS
PULSEPAY_ANDROID_KEY_PASSWORD
```

When they are unset, release builds fall back to the debug keystore so that a
developer can check a release build compiles without holding production keys. That
fallback must never be used for anything that leaves a developer machine: the
debug keystore's password is public and identical in every React Native project,
so anyone can re-sign an APK signed with it.

Verify what a build was actually signed with:

```bash
apksigner verify --print-certs app/build/outputs/apk/release/app-release.apk
```

The upload key is held outside this repository. Losing it means no further updates
can ever be published against the `ng.com.pulsepay.app` application id, so it is
backed up independently of any developer machine.

## Runtime testing: why there is no emulator here

Investigated and ruled out, so nobody repeats the exercise:

| Option | Result |
|---|---|
| x86_64 system image | **Impossible.** `/dev/kvm` does not exist and `/proc/cpuinfo` advertises neither `vmx` nor `svm`, so there is no hardware virtualisation to fall back on. |
| arm64-v8a system image | **Impossible.** Installed API 24 arm64 and tried to boot it. The emulator refuses outright: `FATAL | QEMU2 emulator does not support arm64 CPU architecture`. Google dropped ARM guest support from the desktop emulator. |
| `-no-accel` / software CPU | Not a way out. It changes the accelerator, not the guest architecture, so it hits whichever of the two failures above applies. |
| BrowserStack / Sauce Labs / AWS Device Farm / Firebase Test Lab | Network-reachable from here, but all need paid account credentials that this environment does not hold. |

So the automated checkpoint is: typecheck, unit tests, and a **signed release build whose
bundle contents are inspected**. That catches native-configuration faults, bundling
faults, and logic faults. It cannot catch anything that only appears once the app is
drawing on a screen — layout, gesture handling, permission dialogs, deep link
resolution, biometric prompts, or SMS autofill.

Those need a physical handset. Install the release APK and drive it by hand.

**Be precise about which kind of verification a claim rests on.** "The release build
contains this code" is not "this screen works".
- Gradle prints deprecation warnings about Gradle 9 compatibility. They come from
  the React Native and Expo Gradle plugins, not from our configuration.
- `Hard link ... failed. Doing a slower copy instead.` during the C/C++ tasks is
  the overlay filesystem refusing hard links. Harmless; it only costs build time.

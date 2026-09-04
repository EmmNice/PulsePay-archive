PulsePay Android **1.0.0 (versionCode 21)** — built locally, free, signed with the existing keystore.

## Install
Download `pulsepay-v21.apk` and open it. It installs **over** the app you already have — **do not uninstall first.**

Uninstalling clears SecureStore, which drops your device binding. That triggers `bindingStepUp`: email OTP on next sign-in and a ₦20,000/24h transfer cap until the binding is re-established. Installing over the top keeps all of it.

## Signature — verified, not assumed
```
installed v20 : 428b00948eb2f584b5a2ae7447bb65f0390ad291523e24ae648c8fd1bea6c09b
this v21      : 428b00948eb2f584b5a2ae7447bb65f0390ad291523e24ae648c8fd1bea6c09b
```
Identical, so Android accepts it as an upgrade. A mismatched signature is the one thing that would have forced an uninstall.

APK SHA-256: `0dcfb4dc4b2672ed3c9db90caf710c9bd9baf22c7fdec310f336d954f68b5a42`

## Why a new binary was needed at all
PR #290 raised `versionCode` 20 → 21 without ever producing a binary. `runtimeVersion` follows the native version, so from that point every OTA update was published for runtime `1.0.0(21)` while the only APK in existence was `1.0.0(20)`. expo-updates only serves an update whose runtime matches the binary, so those updates were unreachable — update group `e9fb86ab` is one that no device could ever have received.

That, not any single bad commit, is why weeks of pushes appeared to do nothing.

## A trap that was closed before release
`e9fb86ab` targets runtime `1.0.0(21)` — the same runtime as this APK — and imports `expo-crypto` and `expo-navigation-bar`, which #312 removed from the dependency tree. Dex inspection confirms neither is compiled into this binary (`expo-application` survives only as a transitive dep of expo-updates).

Left alone, this APK would have run correctly on first launch, quietly downloaded `e9fb86ab` in the background, and **crashed on the second launch** calling into two native modules that were never compiled in. Current `main` was therefore republished to runtime `1.0.0(21)` as group `22cae258`, so the newest update for this binary is this binary's own code.

Runtime `1.0.0(20)` still resolves to `23f39a37`, so an install that stays on v20 is unaffected.

## Build provenance
- `eas build --local`, profile `preview`, channel `preview` — no cloud build minutes used
- JDK 17 (Temurin), Android SDK 36, build-tools 36.0.0, NDK 27.1.12297006
- Gradle `assembleRelease`: BUILD SUCCESSFUL in 9m 24s
- `pnpm verify`: all gates passed
- Update URL unchanged (`2d2fbbfd-38b4-499d-ab93-2dcae2c89c40`), so future OTA updates still reach this install

## Still open
The original launch crash is **not** diagnosed. No crash report from today ever arrived — the `pinning_started` record I previously read as evidence was dated 2026-08-31, from the versionCode 6 era, and I was wrong to cite it. This APK removes the stale-binary variable so the question can finally be asked cleanly; it is not itself a proven fix.

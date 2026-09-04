/**
 * lib/nativeBinaryContract.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * What the installed Android binary actually contains, and therefore what an over-the-air
 * update is allowed to depend on.
 *
 * ## Why this file exists
 *
 * An over-the-air update ships JavaScript. It cannot ship native code. So a dependency added
 * to `package.json` after the current APK was built **does not exist on any installed device**,
 * and code that reaches for it is code that cannot work until somebody pays for a new build.
 *
 * That is not a theoretical hazard. It cost a day:
 *
 *   1. `#290` added `expo-application`, `expo-crypto` and `expo-navigation-bar` — three native
 *      modules — to an app whose newest binary was `versionCode 20`, built an hour earlier from
 *      `3a7e801`. None of the three are in that binary.
 *   2. The same commit bumped `android.versionCode` to **21**. With
 *      `runtimeVersion.policy = "nativeVersion"` that makes every published update's runtime
 *      `1.0.0(21)` — **a runtime no installed device has**, so the phone silently received
 *      nothing at all. Reverted six minutes later in `#291`, but nothing had flagged it.
 *   3. `#291` then guarded the three modules behind lazy `require`s in `try`/`catch`. The
 *      guards are correct as far as they go, and the app still crashed on launch.
 *   4. The response was `eas update:roll-back-to-embedded`, which does not undo the last update
 *      — **it discards every update**. The owner's phone reverted to the bundle inside the v20
 *      APK, losing every screen shipped since it was built: the bank-transfer redesign, Add
 *      Money, bills, electricity, the support centre, the dashboard. The owner reported it as
 *      "you changed my design", and was right.
 *
 * The lesson is not "guard native modules better". It is that **the OTA path must not reference
 * a native module the binary does not contain**, and that this is a checkable fact rather than
 * something to remember. `nativeBinaryContract.test.ts` checks it.
 *
 * ## What to do when a new APK is built
 *
 * Both values below change together, in the same commit as the build:
 *
 *   1. Set `SHIPPED_VERSION_CODE` to the `versionCode` the APK was built with.
 *   2. Add any newly-compiled native modules to `MODULES_IN_BINARY`.
 *
 * Until then, adding a native dependency is a change that cannot reach a customer, and the
 * test will say so.
 */

/**
 * The `versionCode` of the newest Android binary that customers actually have installed.
 *
 * `app.json`'s `android.versionCode` must equal this. They are separate values on purpose:
 * `app.json` says what the NEXT build will be, this says what the LAST build was, and an OTA
 * only reaches a device when they agree. A bump that gets ahead of a build orphans every
 * update silently — no error, no crash, the phone simply never sees it. That is exactly what
 * `#290` did.
 *
 * Latest APK for reference:
 * `https://expo.dev/artifacts/eas/eYKSeTrusoHxU_67LHfCKgcoDqNvXtLjXrv-WcE7zY0.apk`
 */
export const SHIPPED_VERSION_CODE = 21;

/**
 * Every native-capable package compiled into that binary.
 *
 * Taken from `package.json` at `3a7e801`, the commit the v20 APK was built from. A package
 * absent from this list may not be imported or `require`d from any code that can reach a
 * device over the air — which, since the whole app ships as one bundle, means anywhere in
 * `app/`, `components/`, `hooks/`, `lib/` or `context/`.
 *
 * Pure-JavaScript dependencies are not listed and do not need to be: they ship in the bundle.
 * This list is only about packages with a native side.
 */
export const MODULES_IN_BINARY: readonly string[] = [
  "@react-native-async-storage/async-storage",
  "expo",
  "expo-blur",
  "expo-build-properties",
  "expo-camera",
  "expo-clipboard",
  "expo-constants",
  "expo-contacts",
  "expo-dev-client",
  "expo-file-system",
  "expo-font",
  "expo-haptics",
  "expo-image",
  "expo-image-manipulator",
  "expo-image-picker",
  "expo-linear-gradient",
  "expo-linking",
  "expo-local-authentication",
  "expo-notifications",
  "expo-print",
  "expo-router",
  "expo-secure-store",
  "expo-sharing",
  "expo-splash-screen",
  "expo-symbols",
  "expo-system-ui",
  "expo-updates",
  "expo-web-browser",
  "jail-monkey",
  "react-native",
  "react-native-gesture-handler",
  "react-native-keyboard-controller",
  "react-native-qrcode-svg",
  "react-native-reanimated",
  "react-native-safe-area-context",
  "react-native-screens",
  "react-native-ssl-public-key-pinning",
  "react-native-svg",
  "react-native-view-shot",
  "react-native-web",
  "react-native-worklets",
] as const;

/**
 * Work that is waiting on a native build, so it is not silently lost.
 *
 * These were implemented in `#290`, could never run on the v20 binary, and were removed from
 * the OTA path rather than left guarded — a guard still puts the reference in the bundle, and
 * the bundle was what was crashing. **Restore them in the same change that ships a new APK**,
 * and delete the entry from this list when you do.
 *
 * Keeping them here rather than as a comment in a random file is the point: this is the file
 * somebody editing `SHIPPED_VERSION_CODE` for a new build has to open.
 */
export const DEFERRED_UNTIL_NATIVE_BUILD: ReadonlyArray<{
  needs: readonly string[];
  what: string;
  why: string;
  restoreIn: string;
}> = [
  {
    needs: ["expo-application", "expo-crypto"],
    what: "A device id derived from the hardware (Android SSAID / iOS IDFV), hashed, used only when no id is already stored.",
    why:
      "Without it the device id is a random value in app-scoped SecureStore, so a customer who " +
      "reinstalls on the SAME phone is unrecognisable. That trips bindingStepUp at login, which " +
      "sets cbnCeilingApplies, which caps them at ₦20,000 for 24 hours and forces an email OTP — " +
      "citing an anti-fraud rule that was never meant to fire for a phone they had been using " +
      "all along. Note this is NOT a regression introduced by removing the code: on the v20 " +
      "binary the modules are absent, so the derivation already returned null and the random " +
      "fallback was already in use. Removing it costs nothing today and defers a real fix.",
    restoreIn: "lib/api.ts — deriveHardwareDeviceId(), called from getOrCreateDeviceId()",
  },
  {
    needs: ["expo-navigation-bar"],
    what: "Setting the Android navigation-bar BUTTON colour to match the theme (light buttons on dark, dark on light).",
    why:
      "Cosmetic only, and the part that mattered already works: the white band on launch was the " +
      "window background, fixed by expo-system-ui, which IS in the binary. Under edge-to-edge " +
      "the nav bar is transparent and only the button tint is ours to set.",
    restoreIn: "hooks/useSystemChrome.ts — the Android branch of the effect",
  },
];

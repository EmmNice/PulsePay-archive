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
 * The v22 APK was built locally with `eas build --local` (the owner's cloud build minutes
 * are unavailable) and signed with the SAME keystore as v20/v21, so it upgrades in place.
 * It is the first binary to contain `expo-application` and `expo-navigation-bar`.
 */
export const SHIPPED_VERSION_CODE = 22;

/**
 * The `buildNumber` of the newest iOS binary customers have installed, or null if none exists.
 *
 * ## Why this is separate, and why null is a real answer
 *
 * Everything above is about Android, because Android is all that has ever shipped. But
 * `runtimeVersion.policy = "nativeVersion"` resolves per platform — from `android.versionCode`
 * on Android and from `ios.buildNumber` on iOS — so the moment an iOS binary exists it has its
 * own runtime and its own OTA contract. `MODULES_IN_BINARY` is shared, which is correct
 * (`eas build` compiles the same dependency list for both), but the *version* is not.
 *
 * Null means iOS has never been built, and that is load-bearing rather than a placeholder:
 * while it is null there is no iOS device to orphan, so an `ios.buildNumber` of "1" in
 * app.json is a statement about the FIRST build rather than a claim about an installed one.
 * The test below therefore does not require the two to agree yet — it requires that they
 * start agreeing the moment this stops being null, which is the point at which getting it
 * wrong begins to cost something.
 *
 * ## What to do for the first iOS build
 *
 *   1. Build it, and note the `buildNumber` EAS used.
 *   2. Set this to that string.
 *   3. From then on, treat it exactly like `SHIPPED_VERSION_CODE`: `ios.buildNumber` in
 *      app.json says what the NEXT build will be, this says what the LAST one was, and an OTA
 *      only reaches an iOS device when they agree.
 *
 * `submit.ios` in eas.json is still `{}` — an iOS build additionally needs an Apple Developer
 * Program membership and its `appleId` / `appleTeamId` / `ascAppId`. That is an account fact,
 * not a code one, which is why it is recorded here rather than stubbed.
 */
export const SHIPPED_IOS_BUILD_NUMBER: string | null = null;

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
  "expo-application",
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
  "expo-navigation-bar",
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
    needs: ["expo-document-picker"],
    what:
      "Attaching a PDF as proof of a name correction — the 'Choose a file' source in " +
      "lib/proofPicker.ts. Everything except the import and the launch call is written and " +
      "tested: availableProofSources() already filters the source out by consulting " +
      "MODULES_IN_BINARY, and proofFormatsNote() already downgrades the copy from " +
      "'PNG, JPG, PDF (Max 5MB)' to 'PNG or JPG (Max 5MB)' while it is absent. Adding the " +
      "package to package.json AND to MODULES_IN_BINARY turns the option and the copy on by " +
      "itself; the only code to write is the DocumentPicker.getDocumentAsync call in " +
      "attachProof, which hands its result to the existing proofFromAsset().",
    why:
      "Without it the mobile app can only attach photographs. A court affidavit or a NIN slip " +
      "that a customer holds as a PDF — which is how they arrive by email — cannot be " +
      "submitted from the phone at all, so those customers have to find a computer to correct " +
      "the spelling of their own name. The server already accepts PDFs and verifies them by " +
      "magic bytes (api-server/src/documentBytes.ts), and the web client already offers them.",
    restoreIn: "lib/proofPicker.ts",
  },
  {
    needs: ["expo-device"],
    what:
      "Real device names in Security → 'Where you're signed in'. The presentation half is " +
      "already written and tested: SessionRow carries an optional `deviceModel`, " +
      "sanitiseDeviceModel() in lib/securityLogic.ts defines exactly what is safe to render " +
      "(32 chars, [A-Za-z0-9 -+.], whitespace collapsed), and deviceName() already renders " +
      "'Pixel 8 Pro · PulsePay app on Android' the moment a model is present. Nothing on the " +
      "screen needs to change. What is missing is the two ends: reading Device.modelName " +
      "here, and a server field to put it in.",
    why:
      "Every handset a customer owns renders as the identical string 'PulsePay app on " +
      "Android', on the one screen whose entire purpose is 'sign out anything you do not " +
      "recognise'. A customer with two Android devices cannot tell which row is which, so the " +
      "feature cannot be used for the thing it exists for.",
    restoreIn: "lib/securityLogic.ts",
  },
  /*
   * ⚠ READ BEFORE TURNING THE ABOVE ON — it is not only a build away.
   *
   * `describeSessionDevice` in api-server/src/security.ts deliberately refuses to store a
   * client-supplied model name, and its docblock says why: "Only the platform is taken from
   * the header — never a free-text model name. This string is displayed back to the customer,
   * and a client-supplied label would let a stolen session name itself 'iPhone 15 Pro' to
   * blend into the list."
   *
   * A model name can ONLY come from the client — a React Native request's user-agent is
   * `okhttp/4.x` on Android, which is why every phone reads "Unknown device" without the
   * server's own label. So shipping real device names means reversing that refusal, and that
   * is the owner's call rather than an implementation detail. It is recorded here rather than
   * quietly decided, the same way the biometric-merge refusal is recorded.
   *
   * If the answer is yes, `sanitiseDeviceModel` is the rule to apply, the model must be stored
   * ALONGSIDE the server-derived platform label rather than replacing it, and it should be
   * pinned once at session creation rather than re-read per request — the same reasoning
   * `inactivityCheck` uses for `clientKind`, so a live session cannot relabel itself later.
   */
  /*
   * Both entries that lived here before were satisfied by v22:
   *   • expo-application — the hardware-derived device id (Android SSAID / iOS IDFV, hashed),
   *     restored in `lib/api.ts` → `deriveHardwareDeviceId()`. This ends the reinstall →
   *     false "new device" → CBN ₦20,000 / 24-hour incident: the same phone now derives the
   *     same id after a reinstall instead of minting a fresh random one.
   *   • expo-navigation-bar — the Android nav-bar background + button colour, restored in
   *     `hooks/useSystemChrome.ts`. This removes the white band along the bottom of the
   *     Data / Bank / Utility screens that the window background alone left behind under
   *     edge-to-edge.
   *
   * Both modules are now in `MODULES_IN_BINARY` (and `package.json`), and
   * `nativeBinaryContract.test.ts` cross-checks that nothing listed here is also in the
   * binary — so an entry re-added for a module that has shipped would fail the suite.
   */
];

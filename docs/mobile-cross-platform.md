# Mobile: cross-platform rules (Android + iOS)

Applies to `artifacts/pulsepay-mobile`. iOS is not a later port. Every feature must
ship able to run on both platforms from the same source.

## Framework

- React Native via **Expo (managed / prebuild)**. Expo SDK 54, RN 0.81.5.
- `android/` and `ios/` are **generated** and gitignored. Never hand-edit them —
  `expo prebuild` recreates them and the edit vanishes. Native configuration goes in
  `app.json` or a config plugin under `plugins/`.
- Native code only when no Expo-compatible module exists. When unavoidable, write an
  Expo config plugin or an Expo Module — never a raw patch to a generated directory,
  and never something that only builds on one platform.
- No `.android.tsx` / `.ios.tsx` file splits for whole screens. Branch narrowly with
  `Platform.select` / `Platform.OS` inside a shared component.

## UI and layout

- Layout is responsive and unit-free where possible: flex, percentages, `gap`.
  No absolute screen dimensions, no `Dimensions.get()` for layout maths.
- **Never** use `StatusBar.currentHeight` (Android-only). Read insets from
  `useSafeAreaInsets()` — it is correct on notch, Dynamic Island, and home-indicator
  devices, and returns zeroes where they don't apply.
- Every screen edge that touches a system inset uses the inset value, not a magic
  number. A hardcoded `83` or `34` is an iPhone measurement leaking into Android.
- Compose fixed content height + inset; do not add an inset to a value that already
  contained one.
- Tab bars, sheets, and headers must be derived from insets so one implementation
  works on both platforms.

## Storage and native capability

Use the cross-platform Expo module. Do not reach for an Android-only library when an
Expo equivalent exists.

| Need | Module |
|---|---|
| Credentials, tokens, session cookie | `expo-secure-store` (Keychain / Keystore) |
| Non-secret local data | `@react-native-async-storage/async-storage` |
| Biometrics | `expo-local-authentication` |
| Camera / document capture | `expo-image-picker` |
| Push notifications | `expo-notifications` |
| Clipboard, haptics, blur, linking | `expo-clipboard`, `expo-haptics`, `expo-blur`, `expo-linking` |

Secrets never go to AsyncStorage on a native platform. `lib/secureStorage.ts` refuses
that fallback deliberately — keep it that way.

## Architecture

UI and logic stay separated, and the logic half must be platform-free:

- `lib/` — API client, auth, validation, business rules, error taxonomy, policy.
  Plain TypeScript. Unit-testable with Vitest and **no React Native imports** beyond
  the thin platform shims already isolated in `api.ts` / `secureStorage.ts`.
- `context/`, `hooks/` — state and wiring.
- `app/`, `components/` — presentation only. No business rules, no money maths.

The backend is the source of truth for every financial decision. The device is an
untrusted client; nothing about a limit, fee, or balance is computed on it.

## Build readiness

- `app.json` must stay valid for **both** platforms at all times. Any Android key
  added needs its iOS counterpart considered in the same change:
  - Android `intentFilters` ⟷ iOS `associatedDomains`
  - Android `permissions` ⟷ iOS `infoPlist` usage descriptions
  - Android `versionCode` ⟷ iOS `buildNumber`
- `expo-build-properties` pins **both** `android` and `ios` blocks.
- `eas.json` is checked in and must contain working Android *and* iOS profiles so the
  app can be built on EAS, Codemagic, or a Mac with no code changes.
- One declaration per dependency. Runtime packages belong in `dependencies`. A package
  must never appear in both `dependencies` and `devDependencies`, and never at two
  different versions.
- Do not install a native module the app does not use. Unused capability modules
  (location, audio, contacts) still trigger App Review questions on iOS.
- App icon must be **opaque** (no alpha channel) or the App Store rejects the build.

## Verifying a mobile change

There is no emulator in the sandbox: no `/dev/kvm`, no hardware virtualisation, and
Google dropped arm64 guest support. See `artifacts/pulsepay-mobile/docs/android-build.md`.

So the checkpoint is typecheck + Vitest + a **release** build. A debug APK loads JS
from Metro and will build green over completely broken JavaScript; only a release
build runs Metro and Hermes and actually validates the bundle.

State plainly which of these a claim rests on. "It typechecks" and "the bundle
contains this code" are both weaker than "this screen works", and only a physical
handset establishes the last one.

# Mobile ↔ Web feature parity — handoff

Branch: `feat/mobile-ios-parity-foundation` · PR #191

This document records the feature-parity work that brought the Expo mobile app up
to the web customer app, what is proven, and what remains blocked by
account/infrastructure access. It is written to be honest about the boundary
between "verified" and "not yet verified".

## What was built (9 parity slices)

Each slice follows the workspace convention: pure logic in `lib/` (no React
Native imports, unit-tested under Vitest), decoupled UI in `app/`, committed and
verified independently.

| # | Feature | Screens | Shared logic | Commit |
|---|---------|---------|--------------|--------|
| 1 | Notifications inbox | `app/notifications.tsx` | `lib/notificationsLogic.ts`, `lib/time.ts` | `b47f2ef` |
| 2 | Transactions list + detail | `app/transactions.tsx`, `app/transaction-detail.tsx` | `lib/transactionsLogic.ts` | `4e2d18b` |
| 3 | Support (hub, create, ticket, report tx) | `app/support/{index,create,[reference]}.tsx` | `lib/supportLogic.ts` | `7dbcb26` |
| 4 | Subscriptions | `app/subscriptions.tsx`, `app/subscription-detail.tsx` | `lib/subscriptionsLogic.ts` | `fdc480b` |
| 5 | Fin money assistant | `app/money-ai.tsx` | `lib/aiLogic.ts` | `b315e00` |
| 6 | Profile view/edit | `app/profile.tsx` | `lib/profileLogic.ts` | `1968c9a` |
| 7 | Security centre | `app/security.tsx` | `lib/securityLogic.ts` | `c585174` |
| 8 | Rewards / referrals | `app/referrals.tsx` | `lib/referralsLogic.ts` | `b582abc` |
| 9 | Forgot / reset password | `app/(auth)/{forgot,reset}-password.tsx` | `lib/authRecoveryLogic.ts` | `8418127` |

Notable API-contract details captured while building:

- **Transactions** — `GET /api/transactions` returns the whole ledger newest-first
  (no pagination). Direction/category/label/icon are derived client-side by
  `transactionsLogic` (a faithful port of the web `lib/transactions.ts`), keyed on
  `type` then `direction`. Statement is emailed via `POST /api/transactions/statement`;
  the direct-PDF download is intentionally omitted on device (needs file/sharing
  native modules the app does not bundle — the PDF still arrives by email).
- **Subscriptions** — `POST /api/subscriptions` charges the first cycle immediately
  and is sent with an `Idempotency-Key`. First-payment date uses forward presets
  rather than a native date picker (no datetime picker bundled; the date only
  anchors the recurrence).
- **Fin** — no streaming (matches backend); the reply renderer coalesces
  `- **Label:** ₦amount` lines into aligned amount tables, ported from the web.
- **Profile** — phone is read-only, matching the web (the web app does not expose
  phone editing either). Avatar upload uses `expo-image-picker` → multipart; DiceBear
  avatars render via `react-native-svg` `SvgUri`.
- **Security** — sessions + change-password + PIN + biometric. No server-side
  2FA (client-only, as on web).
- **Forgot password** — emailed link, not OTP. Mobile collects the email; the reset
  screen is reached from the emailed deep link (`?token=`) using the already-configured
  `pulsepay` scheme.

## Onboarding fixes (web + backend) — commit `bafc3d5`

Reported during the work:

1. **Premature "account created" message.** The "Welcome to PulsePay!" email fired
   the instant the email was verified (`localAuth.ts`, in `POST /api/auth/verify-otp`),
   before phone/profile were done. It now fires only from `POST /api/onboarding/profile`,
   the single point where `onboardingStep` reaches `COMPLETE`. **No real state bypass
   ever existed** — the server gating (`advanceIfContactsVerified`, the sole `COMPLETE`
   writer, and the `ProtectedRoute` gate) already prevented reaching the dashboard early;
   the defect was purely premature *messaging*.
2. **Combined verification + 3-step onboarding.** `Signup.tsx` now verifies email
   and phone on ONE screen (`ContactVerificationScreen` with two `OtpSection` cards
   that collapse to a verified state), and the interstitial "Account Created"
   `WelcomeScreen` (the 4th step) is removed — the customer goes straight to the
   profile step. The rail is trimmed to 3 input steps (Account / Verify / About you).

## Verified (test-proven, in this environment)

- **Mobile unit tests:** 309 pass across 21 files (`pnpm --filter @workspace/pulsepay-mobile test`),
  including `routes.test.ts` which asserts every literal navigation target resolves to a real route file,
  and `kycTier2.test.ts` which asserts the 9PSB bundle against the provider adapter's own requirement list.
- **Mobile typecheck:** clean (`tsc --noEmit`).
- **Mobile bundles:** `expo export --platform all` produces android + ios + web
  bundles; both `.hbc` files carry the valid Hermes magic `c61fbc03c103191f`.
- **Mobile native projects:** `expo prebuild` succeeds for both android and ios (`--no-install`).
- **api-server:** typecheck clean; 56 onboarding/authorisation tests pass.
- **web:** typecheck clean; 135 tests pass; full `vite build` (APP_TARGET=customer) succeeds.

## NOT verified — blocked by account / infrastructure access

- **Real-device behaviour.** No emulator or handset is available here. The parity is
  proven at the bundle/typecheck/unit level, not by running the app on iOS/Android
  hardware. Gestures, keyboard behaviour, push delivery and deep-link resolution
  should be smoke-tested on a device.
- **EAS Android build.** Deliberately NOT triggered (paused by request; no credits
  spent). Run `eas build -p android --profile preview` when ready.
- **iOS delivery.** Blocked — no Apple Developer account. The codebase builds for iOS
  (prebuild + Hermes export succeed) but cannot be signed/submitted.
- **Tier 2 against the real 9PSB sandbox.** The client side is now built and tested on
  both apps (see "KYC Tier 2" below), but no request has been made to 9PSB from here.
  What remains unproven is the provider's own acceptance of the bundle: the adapter
  flags `channelType` (our own invention, not in the §6a field list) and the `idType`
  code as candidate causes of a code-96 rejection. That needs one sandbox run.

## KYC Tier 2 — the 9PSB document bundle

Tier 2 could not succeed from **either** client. There is no standalone NIN lookup at
9PSB (`PsbAdapter.verifyNin` → UNSUPPORTED), so Tier 2 rides on `wallet_upgrade`
(WaaS v3.1 §6a), and `PsbAdapter.upgradeWalletTier` refuses the call *locally* unless
the whole bundle is present. Both apps sent only the ID number, so the adapter's
`missing` list was never empty and the request never reached the provider — which
presented to customers as "NIN verification is broken".

Fixed by collecting what §6a actually mandates:

- Five base64 images: `userPhoto`, `idCardFront`, `idCardBack`, `customerSignature`,
  `utilityBill`
- Text: `idNumber`, `idIssueDate`, `idExpiryDate` (all types except NIN, which does not
  expire), `houseNumber`, `streetName`, `state`, `city`, `localGovernment`, `pep`,
  `nearestLandmark`, optional `placeOfBirth`

| Piece | Location |
|-------|----------|
| Field list, validation, payload builder, size budget | `lib/kyc-tier2` (shared workspace package) |
| Mobile wizard | `artifacts/pulsepay-mobile/app/kyc/identity.tsx` |
| Mobile capture (camera/library → base64) | `artifacts/pulsepay-mobile/components/DocumentCapture.tsx` |
| Web wizard | `artifacts/pulsepay-web/src/features/kyc/Tier2Wizard.tsx` |
| Web upload (canvas downscale → JPEG → base64) | `artifacts/pulsepay-web/src/features/kyc/DocumentUpload.tsx` |

Both clients import the **same** package, because two copies of that field list is how
they drifted from the provider in the first place. Both send raw base64 with no `data:`
prefix. Five images share one request against the server's 12 MB JSON limit, so each is
downscaled and budgeted (1.6 MB per image, 6 MB total).

Guard rails:
- A mobile test reads `PsbAdapter.ts` and asserts the built bundle satisfies the
  adapter's own `required` list — add a mandatory field server-side and the mobile
  suite fails instead of the provider silently rejecting.
- A web test fails if the one-field `{ nin }` call ever returns, and asserts the web
  strips the `data:` prefix so both clients send an identical shape.

A 202 from the provider is treated as **pending**, not success — the §9b
account-upgrade webhook settles it. If the adapter reports `missing`, the UI names
those fields rather than showing a bare failure.

Tier 3 is unchanged: it is an internal compliance review
(`/api/kyc/address` + `/api/kyc/address/upload`), not a 9PSB call.

### Business / corporate accounts

The backend exists (`GET`/`POST /api/business/verification`, requiring Tier 2, plus an
admin submit-to-provider path). There is **no web UI for it at all**, so nothing was
mirrored on mobile — building one would have invented a flow the web does not have.
Consistent with 9PSB contacting you directly for that registration. Flagged as a
product decision, not an oversight.

## To run locally

```
export PATH="/root/.nvm/versions/node/v22.23.2/bin:/usr/bin:$PATH"
cd artifacts/pulsepay-mobile
pnpm --filter @workspace/pulsepay-mobile run test        # 278 tests
pnpm --filter @workspace/pulsepay-mobile run typecheck   # clean
./node_modules/.bin/expo export --platform all --output-dir dist
```

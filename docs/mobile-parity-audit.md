# Mobile feature-parity audit

Recorded before any mobile implementation work, per the build directive's "audit
first" requirement. Everything below is derived from the code in this repository,
not from assumption. Line references are to the state of `main` at the time of
writing.

---

## 1. What already exists, and the decision about it

`artifacts/pulsepay-mobile` is a real Expo application, not a stub:

| Property | Value |
|---|---|
| Framework | Expo SDK 54, Expo Router v6, React Native 0.81.5 |
| Architecture | New Architecture enabled (`newArchEnabled: true`), React Compiler on |
| Size | 5,940 lines of TS/TSX across 29 route files, 12 components |
| Routes | 6 auth screens, 5 tabs, 18 modal screens |
| Native modules wired | `expo-secure-store`, `expo-local-authentication`, `expo-blur`, `expo-symbols`, `expo-image-picker`, `react-native-keyboard-controller` |
| API integration | Real. Cookie-session auth against the live backend, device-id binding, `ApiError` with status + body |

### The question asked: was it built before the UI was designed, and should it be rebuilt?

**Partly, and no — it should be extended, not rebuilt.**

It *was* started against the older visual language: `constants/colors.ts` used to
carry `#2563EB` blue while claiming in its own docblock to mirror the web app
"exactly". That has since been corrected — the file now carries the Pulse Coral
tokens derived from `pulsepay-web/src/index.css`, including the `primary` vs
`primaryFill` split that exists because white on `#D86552` is 3.56:1 and fails
WCAG AA. The fonts are already Outfit + Plus Jakarta Sans, matching the web
design system. `app.json`'s splash was still the retired blue and was fixed in
PR #168.

Measured token adoption across the existing screens:

| | Screens |
|---|---|
| Use design tokens, no hardcoded hex | 21 of 29 |
| Use tokens + a small number of hardcoded hex | 8 of 29 (mostly carrier brand colours in the bills screens, which is legitimate) |

So the design foundation is correct and on-brand today. Rebuilding would discard
working correct token wiring, correct typography, a sound Expo Router structure,
and an API layer that already handles the backend's awkward `202
REQUIRES_REACTIVATION` device-conflict contract. The real deficit is **coverage
and security depth**, not visual language.

**Decision: keep the foundation, replace the parts that are wrong, and build out
the missing ~80% of the surface.** The parts that are wrong are named in §4.

---

## 2. The parity contract

The backend is the single source of truth and exposes roughly **120
customer-facing endpoints** (excluding `/api/admin/*`). A complete inventory lives
in the audit trail of this work; the summary by domain:

| Domain | Endpoints | Mobile today |
|---|---|---|
| Auth & session | 21 | 6 (login, signup, verify-otp, reactivate, logout, me) |
| Onboarding | 3 | 0 |
| KYC (tier 1/2/3, business) | 11 | 0 |
| Wallet & virtual account | 9 | 4 |
| Transactions & statements | 6 | 1 (list only) |
| Transfers | 8 | 3 |
| Bills / VAS | 9 | 4 |
| Cards | 18 | 5 |
| Vault | 5 | 4 |
| Support | 12 | 0 |
| AI (PulseAssist + Fin) | 12 | 0 |
| Notifications & push | 8 | 0 |
| Profile, settings, PIN | 8 | 1 (pin/set) |
| Misc customer | 8 | 0 |
| **Total** | **~138** | **~28** |

The mobile app currently reaches about **20 % of the customer surface**.

---

## 3. Feature-parity checklist

Legend: **✅ present** · **◑ partial** · **❌ absent**

### 3.1 Authentication & session
| Capability | Web | Mobile | Notes |
|---|---|---|---|
| Email/password login | ✅ | ✅ | |
| Signup (first/middle/last, email, phone, password, terms) | ✅ | ✅ | phone + termsAccepted were missing and were fixed |
| Email OTP verification | ✅ | ✅ | field is `code`, not `otp` |
| Phone verification | ✅ | ❌ | `POST /api/auth/verify-phone` |
| Failed-password countdown ("3 attempts remaining") | ✅ | ❌ | server returns `attemptsRemaining` on `INVALID_CREDENTIALS` |
| 24-hour lockout + recovery routing | ✅ | ❌ | `LOGIN_BLOCKED` with `recovery: facial_verification \| password_reset \| support` |
| Facial verification unlock after lockout | ✅ | ❌ | `FACIAL_VERIFICATION_REQUIRED` → selfie → `POST /api/auth/facial-verification` |
| Device conflict / reactivation OTP | ✅ | ✅ | 202 `REQUIRES_REACTIVATION` handled correctly |
| Forgot / reset password | ✅ | ❌ | |
| Re-auth for sensitive screens | ✅ | ❌ | `POST /api/auth/verify-password` |
| Session list + revoke one / revoke others | ✅ | ❌ | `/api/sessions` |
| Account deletion + cancel + status | ✅ | ❌ | regulated retention rules apply server-side |
| Idle step-up (`STEP_UP_REQUIRED`, 5 min) | ✅ | ❌ | cured by submitting the transaction PIN |

### 3.2 Onboarding & KYC
| Capability | Web | Mobile | Notes |
|---|---|---|---|
| Server-driven onboarding steps | ✅ | ❌ | `GET /api/onboarding/status` drives ordering; never guess client-side |
| DOB / gender / address / state / LGA | ✅ | ❌ | `@workspace/nigeria` supplies 37 states, 774 LGAs |
| Tier 1 — BVN + DOB + OTP | ✅ | ❌ | `POST /api/kyc/tier1`, then `POST /api/kyc/verify-otp` |
| Tier 2 — NIN / ID type + number | ✅ | ❌ | `GET /api/kyc/id-types` first; `idType` is a numeric 9PSB code |
| Tier 3 — address + document upload | ✅ | ❌ | multipart to `/api/kyc/address/upload`, then admin review |
| Business / CAC verification | ✅ | ❌ | `GET|POST /api/business/verification` |
| KYC status + tier display | ✅ | ❌ | `GET /api/kyc/status` |
| Signed short-lived document access | ✅ | ❌ | `GET /api/kyc/docs/:token` |

### 3.3 Money
| Capability | Web | Mobile | Notes |
|---|---|---|---|
| Wallet balance | ✅ | ✅ | server-authoritative |
| Virtual account display + create | ✅ | ✅ | |
| Transaction list | ✅ | ◑ | no pagination on mobile |
| Transaction detail | ✅ | ❌ | `GET /api/transactions/:id` |
| Statement (JSON, PDF, email) | ✅ | ❌ | PDF must be fetched then shared via OS sheet |
| Public statement verification | ✅ | ❌ | |
| PulsePay→PulsePay transfer | ✅ | ✅ | |
| Bank transfer | ✅ | ✅ | |
| Internal-account detection on the bank screen | ✅ | ❌ | `resolve-account` → `isInternal`; server also refuses with 409 `ACCOUNT_IS_INTERNAL` |
| Beneficiaries | ✅ | ❌ | |
| Fee preview | ✅ | ❌ | `GET /api/pricing/fee-preview` |
| Airtime / Data / Electricity / Cable | ✅ | ✅ | data plan catalogue is server-priced |
| Subscriptions (+ attempts, resume) | ✅ | ❌ | dunning history is customer-visible |
| Money analytics (summary/trends/insights) | ✅ | ❌ | |

### 3.4 Cards
| Capability | Web | Mobile | Notes |
|---|---|---|---|
| List, create, reveal PAN/CVV | ✅ | ✅ | reveal is re-authorised per request |
| Pricing + live FX quote | ✅ | ◑ | must read `GET /api/cards/fx`, never hardcode |
| Fund (NGN→USD, rate-drift guard) | ✅ | ◑ | `expectedUsd` guard not sent |
| Withdraw | ✅ | ✅ | currency declared by field name |
| Freeze / unfreeze | ✅ | ❌ | must synchronise to the issuer server-side |
| Archive / unarchive | ✅ | ❌ | |
| Terminate (requires PIN) | ✅ | ❌ | 400 `PIN_REQUIRED` |
| Card ATM PIN set/verify | ✅ | ❌ | distinct from the transaction PIN |
| Channel controls / limits | ✅ | ❌ | |
| Merchant tokens | ✅ | ❌ | |
| Card transactions | ✅ | ❌ | |
| Disputes | ✅ | ❌ | |

### 3.5 Vault
| Capability | Web | Mobile | Notes |
|---|---|---|---|
| List, create, deposit | ✅ | ✅ | |
| Withdraw | ✅ | ✅ | |
| Early-break penalty **preview** | ✅ | ❌ | `GET /api/vault/:id/withdraw-preview` is authoritative; never compute the rate on device |

### 3.6 Support, AI, notifications
| Capability | Web | Mobile | Notes |
|---|---|---|---|
| Ticket list / create / detail / reply | ✅ | ❌ | |
| Assist, escalate, confirm, reopen | ✅ | ❌ | |
| Report a transaction | ✅ | ❌ | |
| PulseAssist chat | ✅ | ❌ | |
| Fin money chat + server-side conversation history | ✅ | ❌ | conversations persist server-side; leaving must not erase |
| Notification list / read / delete | ✅ | ❌ | |
| Push registration | ✅ (web push) | ❌ | mobile needs native push, complementing email/SMS |

### 3.7 Profile & security
| Capability | Web | Mobile | Notes |
|---|---|---|---|
| Profile edit, avatar | ✅ | ❌ | phone change triggers a 12 h transfer hold |
| Change password | ✅ | ❌ | also triggers a hold |
| PIN set / change | ✅ | ✅ | |
| PIN reset by OTP | ✅ | ❌ | |
| Security centre (sessions, PIN status, KYC tier) | ✅ | ❌ | |
| App lock policy | ✅ | ◑ | see §4.1 — the mobile implementation is unsound |
| Money-out restriction visibility | ✅ | ❌ | `transfersRestrictedUntil`, `transferHold` on `/api/auth/user` |

---

## 4. Defects in the existing mobile app that must be fixed, not carried forward

### 4.1 Biometric unlock fails **open** — security defect
`context/AuthContext.tsx` `biometricUnlock()` returns `true` (unlocked) in three
separate situations that are not a successful authentication:

```ts
if (Platform.OS === 'web') return true;                 // running on web
if (!hasHardware || !isEnrolled) return true;           // no biometric hardware
} catch { return true; }                                 // ANY thrown error
```

So the lock is bypassed by running on web, by a device with no enrolled
biometric, or by provoking any exception. The build directive is explicit — "Do
not implement fake biometric authentication" — and the web app already deleted an
equivalent piece of theatre for the same reason. This must fail **closed**, and
must fall back to a real server-verified credential check rather than to
`true`.

### 4.2 `verifyPin` discards the backend's security signal
```ts
try { await api.post('/api/pin/verify', { pin }); return true; } catch { return false; }
```
The backend returns `attemptsLeft`, and `ACCOUNT_LOCKED` with
`transfersRestrictedUntil`. Collapsing all of that to `false` means the customer
cannot be told how many attempts remain or that they have been locked out — the
exact information the web `PinVerifyModal` shows.

### 4.3 No idempotency on any money-moving call
`lib/api.ts` never sends `Idempotency-Key`. Every money route either requires it
or derives one from a body fingerprint — and with a derived key, a genuine
"send the same amount twice" is indistinguishable from a retry, returning 409
`IDEMPOTENCY_DERIVED_DUPLICATE`. On the mobile networks this app targets, that is
not an edge case.

### 4.4 No handling of the restriction/error taxonomy
The backend emits `TRANSFERS_RESTRICTED`, `TRANSFER_HOLD_ACTIVE`, `VELOCITY_*`,
`STEP_UP_REQUIRED`, `ACCOUNT_IS_INTERNAL`, `ACCOUNT_LOCKED`, `WRONG_PIN`,
`PIN_SETUP_REQUIRED`, `DUPLICATE_TRANSACTION`, `PAYMENT_OUTCOME_UNCONFIRMED`,
`IDEMPOTENCY_*`. Mobile surfaces the raw `message` for all of them, so a
recoverable state (re-enter your PIN) is presented identically to a failure.

### 4.5 Session cookie handled by hand
`persistCookieFromResponse` regexes `connect.sid` out of `set-cookie`. It works,
but it stores the session token via `expo-secure-store` on native and
**`AsyncStorage` on web** — the latter is unencrypted. Acceptable only because the
web target is a development convenience, and it must never be the shipped
configuration.

### 4.6 Declared-but-unused shared client
`package.json` depends on `@workspace/api-client-react`, and **no source file
imports it**. Either use it or drop the dependency; a declared dependency that
nothing imports is a false signal about where the API contract lives.

### 4.7 No responsive scaling system
Spacing and type sizes are literal numbers. The directive requires small→large
phones, notches, Dynamic Island, font scaling and safe areas. There is no
scaling utility, and `useColors` is the only design hook.

### 4.8 Not deployable as an app
No `eas.json`, no `ios/` or `android/` directories, no bundle identifiers
(`ios` is `{ supportsTablet: false }`, `android` is `{}`), 2 image assets, and no
push configuration. The `dev` script was Replit-shaped until PR #168.

---

## 5. What cannot be done in this environment — stated plainly

These are physical constraints of the build environment, not scope decisions.

| Requirement | Status | Reason |
|---|---|---|
| Compile/sign an **iOS** build | **Impossible here** | iOS compilation requires macOS + Xcode. This sandbox is Amazon Linux 2023. No amount of configuration changes that. |
| Compile a signed **Android** APK/AAB | **Not currently possible** | No Android SDK (`ANDROID_HOME` unset, no `sdkmanager`/`adb`). Gradle 8.14 and JDK 25 are present, so the SDK could be installed, but there is no signing keystore and no Play Console. |
| **EAS / cloud builds** | **Not possible** | No Expo account credentials in this environment. |
| **Simulator / emulator device matrix** (small/standard/large iPhone, Dynamic Island, multiple iOS and Android versions) | **Not possible** | Requires Xcode Simulators (macOS) or an Android emulator with KVM. |
| Physical-device testing, incoming call, rotation, poor-network behaviour | **Not possible** | No devices attached. |
| App Store / Play Store submission | **Not possible** | No developer accounts or certificates. |

**What can be verified here:** TypeScript type-checking across the workspace,
unit and logic tests under Vitest, Metro bundling, and — importantly — the
**backend half** of every mobile flow, including attacking the API surface the
way §36 of the directive demands. Backend authority is testable here; client
rendering on a physical iPhone is not.

Any claim that the mobile apps are "production complete" would therefore be
unverifiable in this environment. Progress is reported against what is actually
proven.

---

## 6. Architecture that this work commits to

```
   PulsePay Web ─┐
 PulsePay Android ├──► the SAME Express API ──► one Postgres, one ledger,
    PulsePay iOS ─┘        (artifacts/api-server)      one KYC record set,
                                                       one card state,
                                                       one fraud engine
```

Rules held throughout, matching the directive:

* No financial logic on the device. Balances, fees, FX rates, limits, penalties,
  tiers and statuses are read from the backend and never computed locally.
* Mobile is an untrusted client. Every sensitive decision is re-validated
  server-side; the existing middleware chain (`enforceKycLimits`,
  `enforceComplianceLimits`, `enforceFraudControls`, `requirePinForDebit`,
  `idempotent`, `requireRecentActivity`, `assertSpendWithinLimits` inside the
  debit transaction) already does this and applies identically to mobile
  callers.
* No provider credentials on the device — no 9PSB, the issuer, Bedrock, AWS or
  database credentials, ever.
* Admin-controlled configuration (FX rate and spread, fees, limits, feature
  flags, KYC settings, fraud controls) is read live from the backend, so an admin
  change takes effect on mobile with no release.

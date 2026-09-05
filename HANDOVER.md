# HANDOVER — read this first

Last updated: 2026-09-05. Written by the agent who did the work below, for whoever picks it up.

---

## ⚠️ 1. THE MOST IMPORTANT THING: no mobile change has reached a phone

**Every mobile change in this repo is real, tested, merged — and invisible on the owner's
handset.** Not because it is broken. Because **nothing has ever published an over-the-air
update for these commits.**

The owner reported this repeatedly and it took too long to explain properly. Here is the whole
picture:

| What updates | How it updates | Has it happened? |
|---|---|---|
| Server + web (`pulsepay.com.ng`) | Railway auto-deploys from `main` | ✅ Yes, automatically |
| Mobile app — **JavaScript** (screens, layout, logic, copy) | `eas update` → OTA, no new APK | ❌ **No. This is the gap.** |
| Mobile app — **native modules** | New APK / IPA build | ❌ No, and only needed for one thing (§4) |

Merging a PR updates `main`, which deploys the **server and web**. It does **nothing** for the
mobile app. The mobile app only changes when somebody runs `eas update`.

### To make the mobile work visible

```bash
cd artifacts/pulsepay-mobile
npx eas-cli update --branch preview --message "settings + transfer layout + name corrections"
```

- Use `--branch preview` if the installed v22 APK was built on the `preview` profile;
  `production` if not. Check with `npx eas-cli channel:list`.
- **Force-stop the app afterwards.** Expo checks for updates on cold start, so a backgrounded
  app will not pick it up.
- This needs Expo login. See §2.

### Why CI cannot do it for you

`.github/workflows/mobile-build.yml` is `workflow_dispatch` (manual) only, it **builds** rather
than publishing OTA, and **GitHub Actions has never succeeded once in this repo** — 581 runs,
0 passes, every one `startup_failure` / `BuildFailed` with `total_jobs: 0` and a 0-byte cache.
`actions/permissions` is enabled/all; the billing API returns 403. Reasoned, not proven: it
looks like an Actions billing/entitlement problem, and it needs a human with billing access.
Written up in `docs/security/production-readiness-actions.md`.

---

## 2. Where the APK came from, and the Expo situation

The owner's **EAS cloud build minutes were unavailable** (unpaid), so the shipped Android
binary was **built locally**:

```bash
cd artifacts/pulsepay-mobile
EAS_NO_VCS=1 npx eas-cli@latest build --platform android --profile preview --local
```

- It was signed with the **same keystore as v20 and v21**, so it upgrades in place rather than
  installing alongside. Keep using that keystore or existing installs will break.
- Artefact: `dist-apk/pulsepay-v22.apk` on branch `release/android-v22-apk`
  (blob `9982bc3777f3984aa9b26affec11879013d5768d`, ~70.6 MB).
- The repo is **private**, so raw/blob URLs 404 for anyone not signed in. `gh api -X POST
  user/repos` returns **403** in the agent sandbox, so an agent cannot create a public mirror
  repo for a shareable download link. The owner has to do that, or attach the APK to a GitHub
  Release, or use any file host.

`eas update` (OTA) is **free** and does not consume build minutes. Only `eas build` does. So
publishing the JS work in §1 costs nothing — it just needs someone logged in.

### 🔴 SECURITY: revoke the Expo token

An Expo access token for the `paypulse-ng` account was pasted into a chat conversation:
`8IHZ-8kLjggWcdVLwyACKJyGxmANlL2GCvNw3NZA`. **Treat it as compromised and revoke it**
(expo.dev → Account → Access tokens). It has not been used by any agent. Do not paste a
replacement into a chat; add it as the `EXPO_TOKEN` GitHub Actions secret instead.

---

## 3. What is done and where it lives

**Merged to `main`** (PR #324, commit `c71310a`) — deployed by Railway:
- All 10 outstanding security-review items closed.
- Document-gated name corrections, end to end: mandatory proof upload on web and mobile,
  `PROCESSING` state so approval and application are separate events, 60-second tokenised
  document view for reviewers, internal failure reasons kept off customer surfaces.
- Byte-level document verification (`artifacts/api-server/src/documentBytes.ts`) — magic
  numbers, extension-vs-content, and for PDFs: truncation, password protection, active content.
- The sandbox-phone-code fix and the "Network error" mislabel fix.
- iOS added to the OTA safety contract (`SHIPPED_IOS_BUILD_NUMBER`).

**Open in PR #325** (branch `fix/pinned-paybar-dead-clearance`) — mobile only, so it also needs
an OTA publish after merge:
- Bank Transfer, cable, electricity, data-plans: removed bottom padding reserved for a pay bar
  that pins itself, and pinned each scroll container to `flex: 1` so the relationship is
  provable rather than dependent on React Native's default sizing.
- Settings: auto-lock chips → a row plus a bottom sheet; referral-code copy button; 16pt
  account row padding.

Gates green at handover: `pnpm verify` in ~103s — **api-server 5564, web 959, mobile 1883**.

---

## 4. NOT DONE — the next agent's queue

### 4a. Bearer-token authentication for mobile — THE BIG ONE, NOT STARTED

Fully specified and every design decision already made by the owner. **No code exists.** It was
not started because a half-migrated auth path is worse than the cookie it replaces, and the
owner explicitly required "no partially migrated authentication state".

Do it on its own branch, as one focused piece of work:

- `refresh_tokens` table: token families, rotation, replay detection, family revocation
  (reuse of an already-rotated token revokes the whole family).
- `POST /api/auth/token`, `POST /api/auth/refresh`, `POST /api/auth/revoke`.
- **15-minute** access tokens, **30-day** rotating refresh tokens.
- **Silently mint from a valid cookie session** — existing users must NOT be forced to log in
  again.
- Middleware accepting **cookie (web) or Bearer (mobile)**, with tests proving neither path can
  weaken the other.
- **Extend the existing biometric authorization flow** for short-lived, single-use transaction
  tokens bound to action + amount. Do **not** build a parallel mechanism —
  `beginAuthorization` / `completeAuthorization` in `artifacts/api-server/src/localAuth.ts`
  already issues a nonce-based grant. Never rely on biometric success alone for server
  authorisation.
- **Preserve** `requireRecentActivity` (`artifacts/api-server/src/security.ts`) and everything
  in `artifacts/api-server/src/idempotency.ts`. Both are in the blast radius and both are load
  bearing on money-out routes.
- Web **stays on secure cookies permanently**.
- Mobile: **`expo-secure-store`** — already in the shipped binary, so this needs **no new APK**.
  `react-native-keychain` would need one; don't reach for it. Single-flight refresh with a queue
  so concurrent 401s trigger one refresh, and recovery to PIN/biometric **without clearing app
  data**.
- Tests: refresh, concurrent 401s, revoked tokens, replay, rotation, sensitive-action
  authorisation, tenant isolation, and regression on the cookie path.

Useful context already established: there is **no customer bearer/JWT path today** — customer
auth is entirely session-cookie (`localAuth.ts`). `activeSessions` exists as a table; there is
no refresh-token table.

### 4b. Security screen refactor — NOT STARTED

Part 1 of the owner's UI brief. Only the Settings half (Part 2) was done. Still wanted:
ScrollView padding `{top:16, bottom:32, horizontal:16}` and top-card clipping on 'Transaction
PIN'; uniform 16pt list rows; semi-transparent branded icon tiles; status pills right-aligned
8px from the chevron; the 'Had this on before?' text turned into an info banner with a 3px left
accent titled "Security Tip"; and **real device names** in "Where You're Signed In" via
`expo-device` — note that `expo-device` is **not** in `MODULES_IN_BINARY`, so it needs a new
build (see §5).

### 4c. PDF picker — built, staged, needs one commit at build time

`expo-document-picker` is a **native** module, so it cannot ship over the air. Everything except
the import is written and tested in `artifacts/pulsepay-mobile/lib/proofPicker.ts`.
`availableProofSources()` reads `MODULES_IN_BINARY`, so the "Choose a file" button and the
"PNG, JPG, PDF (Max 5MB)" copy switch on **by themselves** once the module is genuinely present.

At the next native build: add the package to `package.json` **and** to `MODULES_IN_BINARY`, then
write the `DocumentPicker.getDocumentAsync` call in `attachProof` (hand its result to the
existing `proofFromAsset`). Recorded in `DEFERRED_UNTIL_NATIVE_BUILD`.

The **server already accepts and verifies PDFs**, and the web client already offers them.

### 4d. iOS — configured, never built

`app.json` and `eas.json` are complete: bundle id `ng.com.pulsepay.app`, associated domains,
four iOS profiles including store-distribution `production`. Nothing is missing from the repo.

**Blocked on an account fact, not code**: an Apple Developer Program membership (~$99/yr) and
`appleId` / `appleTeamId` / `ascAppId` in `eas.json`'s `submit.ios`, which is currently `{}`.

When the first iOS build happens, set `SHIPPED_IOS_BUILD_NUMBER` in
`lib/nativeBinaryContract.ts` to the `buildNumber` it used. Until then it is `null`, which is
deliberate — no iOS device exists to orphan yet.

Android/iOS capability parity is structural: `MODULES_IN_BINARY` is a **single shared list**
because `eas build` compiles one dependency set for both, and a test forbids a second
iOS-specific list.

---

## 5. Rules that will bite you (learned the hard way in this repo)

**Never reference a native module that is not in `MODULES_IN_BINARY`.** Read
`artifacts/pulsepay-mobile/lib/nativeBinaryContract.ts` before adding any dependency. A lazy
`require` inside `try`/`catch` is **not** sufficient — that was tried in #291 and the app still
crashed on launch, and the rollback (`eas update:roll-back-to-embedded`) **discarded every
update**, reverting the owner's phone to a months-old bundle and losing every screen shipped
since. The owner reported it as "you changed my design" and was right.

**`app.json`'s `versionCode` says what the NEXT build will be; `SHIPPED_VERSION_CODE` says what
the LAST one was.** With `runtimeVersion.policy = "nativeVersion"`, a bump that gets ahead of a
build orphans every OTA silently — no error, no crash, the phone simply never sees it.

**Do not merge "Biometric unlock" with "Quick sign-in"** on the Settings screen. The owner asked
for it twice; it was refused twice, and there is a test pinning the refusal. Unlock lifts a
local privacy overlay on an existing session; Quick sign-in provisions a server-issued,
device-bound credential that can **create** a session. One switch means enabling a screen lock
silently issues a password-equivalent on the handset.

**Never commit directly to `main`.** Railway auto-deploys it. Merge a PR instead.

---

## 6. Things I could not verify — do not assume these are fine

- **Whether all 105 shared web/mobile endpoints use the same HTTP method.** Only the known
  divergences were checked. See `docs/parity/web-mobile-parity-audit.md`.
- **Whether web's `.dark` CSS scope matches mobile's dark palette numerically.** The token
  parity test covers light mode only. Mobile's dark surfaces are a cool violet annotated "per
  the brief" against a warm coral light stack — that needs a design answer before a test can
  assert it.
- **Which path `src/pages/CableTV.tsx` actually posts to** — mobile calls `/api/cable/subscribe`,
  web's route registry declares `POST /api/cable/pay`. Ten minutes of work; nobody should trust
  either until it's checked.
- **`PSB_BASE_URL` looks like a sandbox or local host in production.** It is pre-existing and may
  be deliberate. Written up as a question for 9PSB, not asserted as a defect.
- **Five status colours differ between web and mobile** (`warning` by 24/255). Recorded with
  measured distances in `designTokenParity.test.ts` rather than "fixed", because every mobile
  value passes WCAG AA and `warning` has *more* contrast headroom than web's (5.42:1 vs
  4.78:1) — repainting would be a small legibility regression made for tidiness. It is a design
  decision, not a bug.

---

## 7. Owner actions nobody else can do

1. **Revoke the leaked Expo token** (§2). Do this first.
2. **Publish an OTA** so the mobile work becomes visible (§1) — free, no build minutes.
3. **Railway: click "Apply 1 change → Deploy".** A staged environment-variable change has been
   sitting unapplied; that is why only one deployment shows for the day.
4. **`TERMII_API_KEY` is unset**, so all SMS including OTP is silently skipped. The sandbox phone
   OTP is therefore currently the **only** way anyone can register. Set `SANDBOX_PHONE_OTP=123456`
   (six digits — the web form has six boxes and only submits when all six are filled, so `1234`
   can never work).
5. **Unblock GitHub Actions billing** (§1) so CI can run at all.
6. **Apple Developer Program membership** if iOS is launching (§4d).
7. Decide on **PDF on mobile** (§4c) and on the **biometric merge** refusal (§5).

---

## 8. Where to look

| Topic | File |
|---|---|
| OTA / native module rules | `artifacts/pulsepay-mobile/lib/nativeBinaryContract.ts` |
| Deferred native work | `DEFERRED_UNTIL_NATIVE_BUILD` in the same file |
| PDF picker, staged | `artifacts/pulsepay-mobile/lib/proofPicker.ts` |
| Document byte verification | `artifacts/api-server/src/documentBytes.ts` |
| Name-correction rules (server) | `artifacts/api-server/src/profileChangeRequests.ts` |
| Web/mobile parity audit | `docs/parity/web-mobile-parity-audit.md` |
| CI + production config findings | `docs/security/production-readiness-actions.md` |
| Railway build config | `railway.toml` |
| Deployment incidents worth reading | `docs/incident-2026-08-16-portal-swap.md` |

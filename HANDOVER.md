# HANDOVER — read this first

Last updated: 2026-09-05. Written by the agent who did the work below, for whoever picks it up.

> **Update, same day — and the mobile work is now ON THE PHONE.**
>
> **§1 is resolved.** An OTA was published to the `preview` branch at commit `a68c1569`,
> Android runtime `1.0.0(22)` — which matches the installed v22 APK, so it is not orphaned.
> It carries PRs #326–#330. **Force-stop the app**; Expo only checks on cold start.
>
> Worth correcting: the claim that "nothing has ever published an OTA" was already out of
> date. `eas update:list --branch preview` shows earlier updates on the same runtime, so the
> channel has been working. What was true is that these particular commits had not been
> published.
>
> All of #326–#330 are merged: bearer auth, the Security screen, real device names, the
> utility-fee fix, and the provider-backed cable catalogue.
>
> Still open: **§4c** (PDF picker — needs a native build; `ACTION_GET_CONTENT` was checked and
> cannot substitute, see that section) and **§4d** (iOS — needs an Apple membership).
>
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

### 🔴 SECURITY: the Expo token was USED, and it STILL needs revoking

The token supplied to the agent environment (as `Expo`, not `EXPO_TOKEN`) was verified by
hash to be **the same token previously committed verbatim into this file**. It has been
redacted from HEAD, which is not a fix — it remains in git history, and history is what an
attacker clones.

**It was used, at the owner's explicit instruction, to publish the OTA above.** That was the
owner's call to make about their own account, and it is recorded here rather than left
implicit. It authenticates as `Kiro (robot)`, Developer role on `paypulse-ng`.

Using it does not make it more compromised — the leak already happened — but it does mean a
credential that other people may hold has push access to the update channel every customer
handset reads. **Anyone holding it can publish arbitrary JavaScript to every installed app.**

**Revoke it:** expo.dev → Account → Access tokens → revoke, then mint a fresh one and supply
it as `EXPO_TOKEN` (that exact name — it is the only one the EAS CLI reads, which is why the
variable named `Expo` would not have worked on its own). Do not paste the replacement into a
chat or a file.

## 3.## 3. What is done and where it lives

**Merged to `main`** (PR #324, commit `c71310a`) — deployed by Railway:
- All 10 outstanding security-review items closed.
- Document-gated name corrections, end to end: mandatory proof upload on web and mobile,
  `PROCESSING` state so approval and application are separate events, 60-second tokenised
  document view for reviewers, internal failure reasons kept off customer surfaces.
- Byte-level document verification (`artifacts/api-server/src/documentBytes.ts`) — magic
  numbers, extension-vs-content, and for PDFs: truncation, password protection, active content.
- The sandbox-phone-code fix and the "Network error" mislabel fix.
- iOS added to the OTA safety contract (`SHIPPED_IOS_BUILD_NUMBER`).

**Merged in PR #325** (`8fa0c82f`) — mobile only, so it also needs an OTA publish:
- Bank Transfer, cable, electricity, data-plans: removed bottom padding reserved for a pay bar
  that pins itself, and pinned each scroll container to `flex: 1` so the relationship is
  provable rather than dependent on React Native's default sizing.
- Settings: auto-lock chips → a row plus a bottom sheet; referral-code copy button; 16pt
  account row padding.

Gates green at handover: `pnpm verify` in ~103s — **api-server 5564, web 959, mobile 1883**.

---

## 4. NOT DONE — the next agent's queue

### 4a. Bearer-token authentication for mobile — ✅ DONE (needs an OTA publish)

Built on `feat/mobile-bearer-authentication`. Every point of the brief is implemented; gates
green at **api-server 5669, web 959, mobile 1930**, `pnpm verify` in 137s.

**Read `artifacts/api-server/src/bearerSession.ts` before you touch any of this.** It documents
the one decision the whole design rests on, and it is not the obvious one.

The obvious implementation — verify the token, set `req.localUser`, `next()` — is a silent
security regression here. Every control that protects money reads `req.session`, and every one
of them **fails open** when there is no session: `requireRecentActivity` (the 5-minute
step-up), `inactivityCheck`, `enforceAbsoluteSessionLifetime`, `idempotent()`, and both grant
mechanisms, which store the grant *on the session*. A bearer path that skipped express-session
would therefore have deleted the step-up requirement and idempotency protection from every
mobile money route — **with the entire existing test suite still green**, because the tests that
pin those gates assert middleware *order* in the route table, not behaviour under a second auth
mode.

So instead: the access token carries the express-session id in its signed payload, and
`bearerSessionShim` presents that id to `express-session` as a correctly signed cookie —
mounted in `app.ts` next to `legacySessionCookieShim`, which does the same thing for the cookie
rename and is the precedent. express-session then hydrates a genuine session. **There is one
authenticated path, so no gate needed changing and neither mode can weaken the other
structurally rather than by convention.**

| Piece | Where |
|---|---|
| Token mint/verify (pure, HMAC, no DB) | `artifacts/api-server/src/bearerTokens.ts` |
| Families, rotation, replay, revocation | `artifacts/api-server/src/refreshTokenStore.ts` |
| The shim + session hydration | `artifacts/api-server/src/bearerSession.ts` |
| `/api/auth/token`, `/refresh`, `/revoke` | `artifacts/api-server/src/bearerAuthRoutes.ts` |
| Table + boot migration | `lib/db/src/schema/schema.ts`, `migrate_refresh_tokens.ts` |
| Mobile store / policy / transport | `lib/tokenStore.ts`, `lib/tokenPolicy.ts`, `lib/api.ts` |

Things worth knowing before changing it:

- **Nobody is signed out by this deploy.** `POST /api/auth/token` is authenticated by the cookie
  the app already holds, so an existing install exchanges it silently on next cold start. The
  app sends **both** credentials; the server prefers the token and falls back to the cookie, so
  this is reversible server-side without stranding an enrolled app.
- **Rotation is one conditional `UPDATE`** (`WHERE token_hash = ? AND rotated_at IS NULL`).
  That is what makes two concurrent refreshes resolve to one winner and one replay. A replay
  revokes the **whole family** and destroys the session it spoke for — spent tokens are
  therefore *retained*, because deleting them would make a replay indistinguishable from a token
  that never existed.
- **`seedRebuiltSession` is not optional.** A refresh that rebuilt a session with no activity
  history would let a handset idle overnight refresh in the background and take its next payment
  straight past the step-up. The family's `last_used_at` is carried into `previousActivityAt`.
- **Never refresh on `STEP_UP_REQUIRED`.** It is a 401 that means "confirm your PIN", not "token
  dead". Refreshing loops forever and the PIN prompt never appears. Encoded in
  `lib/tokenPolicy.ts`, pinned by tests.
- `expo-secure-store` was already in the shipped binary, so **this needs no new APK** — but it
  does need an **OTA publish** (§1) before any of it reaches a phone.
- Web stays on secure cookies permanently. `bearer-session-hydration.test.ts` asserts a
  cookie-only 401 is still byte-identical to `{ message: "Unauthorized" }`.

Transaction grants are now bound to **action + amount** (`biometricPin.ts`), extending the
existing session-resident grant rather than adding a parallel one. A grant minted for ₦100 no
longer authorises ₦500,000. Grants with no amount keep their old behaviour, which is required:
`card_reveal`/`card_terminate` move no value, and a shipped app build that sends no amount must
not lose biometric payments to a server deploy.

One pre-existing flake to be aware of: `statement-format.test.ts` > "column widths do not exceed
the content width" takes ~1.2s and can time out under full-suite parallel load. It is unrelated
to this work and passes in isolation and on re-run.

### 4b. Security screen refactor — ✅ DONE (needs an OTA publish)

PR #327, plus real device names in a follow-up. All of it pure JavaScript, so it runs on the
v22 binary already installed — no build needed, only `eas update`.

Delivered: ScrollView padding `{top:16, bottom:32, horizontal:16}`; uniform 16pt rows on
*both* row kinds, matching Settings; branded `${colors.primary}18` icon tiles; status pills
grouped 8pt from the chevron; the top/bottom rows given the card's own radius so the
`overflow: 'hidden'` card stops clipping their pressed state; and 'Had this on before?' rebuilt
as a **Security Tip** banner with a 3pt left accent.

Two things worth knowing if you touch it:

- **`paddingBottom` is `bottomPad + 32`, not a bare 32.** Dropping the safe-area inset puts the
  last row under the Android system nav bar — the pay-bar clearance mistake from #325 in the
  other direction. A test pins it.
- **The card radius is a named constant** (`CARD_RADIUS`). The card and both end rows have to
  agree on it or the corner shows a hairline of card colour under a pressed row.

#### Real device names — shipped, and `expo-device` was never needed on Android

The brief said this needed `expo-device`, which is not in `MODULES_IN_BINARY`. That turned out
to be wrong, and the correction is worth remembering for the next feature that looks
build-blocked: **`Platform.constants` on Android already carries `Model`, `Brand` and
`Manufacturer`**, and it comes from `react-native` itself. So this shipped over the air.

iOS genuinely cannot do it — `PlatformConstantsIOS` has no model — so `pickDeviceModel` returns
null there and those sessions keep the server-derived platform label. Recorded in
`DEFERRED_UNTIL_NATIVE_BUILD` as an iOS-only item. Nobody is affected: no iOS binary exists.

**This reversed a documented security refusal, with the owner's explicit approval.**
`describeSessionDevice` in `security.ts` had refused to store a client-supplied model name —
"a client-supplied label would let a stolen session name itself 'iPhone 15 Pro' to blend into
the list". The refusal was correct in itself, but its cost was worse: every Android handset
rendered as the identical string on the one screen whose purpose is "sign out anything you do
not recognise", so a customer with two Android phones could not use the feature at all.

Four constraints keep the original objection answered, and **all four are load bearing — do not
relax one without re-reading `deviceModel.ts`**:

1. **Sanitised server-side** (`sanitiseDeviceModel`, `artifacts/api-server/src/deviceModel.ts`).
   The client sanitises too, but that is a courtesy; the server's copy decides what is stored.
   It strips the `·` the UI uses to join model and platform, so a model cannot render itself as
   two facts one of which the server never said.
2. **Never replaces the platform label.** `device_model` is a separate column from
   `device_info`; the latter is still server-derived and still shown. A spoofed model therefore
   cannot misrepresent what *kind* of session it is.
3. **Pinned once, at session creation**, by the three login paths and nothing else — the same
   reasoning `inactivityCheck` applies to `clientKind`. A test forbids any `UPDATE ... SET
   device_model` anywhere in the server, because that would silently undo the pinning.
4. **Length-capped at 32**, so a label cannot push the row layout around.

The rule exists in two places (server and app). A test reads both files and fails if the
character class, the cap, or the pipeline stop matching — two copies of a validation rule drift,
and the dangerous direction is the client becoming more permissive than the server.

Residual risk, stated plainly: a stolen session on an attacker's phone reports that phone's real
model, and an attacker can send any string that survives sanitisation. What they cannot do is
make their row indistinguishable from the customer's own — "This device" is resolved from the
session id, not from any of this.

### 4c. PDF picker — still needs a native build. `ACTION_GET_CONTENT` was checked and cannot help

Checked on request, because the `expo-device` assumption in §4b turned out to be wrong and it
was worth asking the same question here. This time the answer is no:

- **`Linking.sendIntent(action, extras)` returns `Promise<void>`.** It fires an Intent and
  cannot receive a result, so `ACTION_GET_CONTENT` — whose entire purpose is to hand back a
  content URI via `startActivityForResult` — cannot be used through it. Verified against
  `react-native/Libraries/Linking/Linking.d.ts`, not from memory.
- **`expo-file-system` does expose `StorageAccessFramework`** (in its `legacy` surface), which
  IS in `MODULES_IN_BINARY`. But that is `ACTION_OPEN_DOCUMENT_TREE` — a DIRECTORY picker. It
  would mean asking a customer to grant persistent read access to a whole folder in order to
  attach one PDF, then listing that folder and having them pick again. Worse UX and a
  materially worse privacy posture than the thing being avoided, to save one native module.

So `expo-document-picker` at the next native build remains the right answer, and the staged
work in `lib/proofPicker.ts` is unchanged. Recorded here so nobody re-litigates it.

### 4c (original note). PDF picker — built, staged, needs one commit at build time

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

**Before assuming a feature needs a native build, check whether `react-native` already does
it.** The device-name work in §4b was written up as blocked on `expo-device` and was not:
`Platform.constants` on Android carries `Model`, `Brand` and `Manufacturer`, from
`react-native`, which is obviously in the binary. That is a whole feature that shipped over the
air instead of waiting for a paid build. `Platform.constants`, `Platform.Version` and
`Dimensions` are all worth checking before reaching for an Expo module.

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
- **`PSB_BASE_URL` points at 9PSB's SANDBOX. Confirmed, and it is deliberate.**
  `GET /api/diag/readiness` on production reports
  `providerUrlWarnings: ["PSB_BASE_URL points at what looks like a sandbox or local host"]`,
  and the owner has confirmed the deployment is deliberately on the 9PSB sandbox while
  testing. So it is not a defect — but it has a consequence worth knowing:

  **The cable catalogue (§4a of the biller work, PR #330) reads its package prices from 9PSB.**
  On the sandbox that means sandbox prices, and if the sandbox does not return a usable cable
  category the endpoint answers 503 and the mobile package list renders
  "We couldn't load the package list." That is by design — there is deliberately no hardcoded
  price list any more — but it does mean cable is only as available as the provider. Verify by
  opening the Cable screen after an OTA; if it cannot load, the rollback is in §4a.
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

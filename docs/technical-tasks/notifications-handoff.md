# Notifications and deep links — handoff

What is implemented, what has never been executed, and exactly what to check on the
first deployment.

Companion documents: [`expo-push-transport.md`](./expo-push-transport.md) for why the
push architecture is shaped the way it is, and
[`../../artifacts/pulsepay-mobile/docs/building.md`](../../artifacts/pulsepay-mobile/docs/building.md)
for the mobile build.

---

## 1. Status, by strength of evidence

**Push notifications are NOT end-to-end complete.** No notification has reached a
handset. The four tiers below are kept deliberately apart, because "the tests pass" and
"a customer received it" are very different claims, and the gap between them is where this
work actually stands.

### 1.1 Proven by tests — no database, no network

Runs anywhere with `pnpm test`.

| What | Where |
|---|---|
| Error taxonomy: which Expo codes disable a token, and which must never | `notifications/__tests__/pushErrors.test.ts` |
| Chunking at Expo's 100-message and 1000-ticket limits; retry on 429/5xx, not on 4xx | `expoPushClient.test.ts` |
| Ticket→row attribution, fan-out, positional alignment | `sendPlan.test.ts` |
| Migration SQL shape: idempotent, both unique indexes, no Web Push columns | `migrate_push_devices.test.ts` |
| the issuer isolation: notification last, `void`ed, outside any transaction | `webhook-notification-isolation.test.ts` |
| `aps-environment` per build profile; EAS project id present and surviving the dynamic config | `pulsepay-mobile/lib/__tests__/appConfig.test.ts` |
| Notification tap allowlist resolves only to real file routes | `notificationsLogic.test.ts` |

### 1.2 Verified against a real PostgreSQL — locally, not staging

Two harnesses, both against **PostgreSQL 18.4**, the version `database-transfer.md` names
as the production target.

`pnpm run test:push-integration` — 20 assertions, six consecutive clean runs:

- a shared handset ends up with **exactly one row, owned by the second user**
- a `DeviceNotRegistered` **receipt** sets `disabled_at`, while the send before it
  reported success
- a replayed dedupe key enqueues once and sends once
- two devices produce two messages from one row
- `MismatchSenderId` leaves every token intact
- the full 1m/5m/25m/2h/10h schedule, then abandoned with the failure kept
- deleting a user cascades devices and queued rows away

`pnpm run rehearse:push-migration` — the upgrade path against the **real 54-table
schema**:

1. pushes the real drizzle schema (54 tables)
2. rewinds to the pre-migration state: the three push tables removed, and
   `push_subscriptions` restored **with a row in it**
3. runs the real migration
4. verifies read-only — **13/13**
5. exercises the shared-handset reassignment and the account-deletion cascade

Step 2 is the point. Pushing the current schema alone creates the push tables directly, so
the migration would have nothing to do and the upgrade path would go untested.

**This is still not staging.** A local database with the real schema is not your database
with real data, real volume, real TLS or real concurrency.

### 1.3 Verified against the real staging database

**Done.** The full bring-up ran against the Railway staging database
(`altaria.proxy.rlwy.net`, PostgreSQL **18.6**, confirmed empty and non-production
beforehand):

1. `db push` provisioned the full application schema — **54 tables**
2. `migrate:push` created the three push tables and dropped `push_subscriptions`
3. `verify:push-schema` — **13/13**, including the UNIQUE-on-token-alone constraint and
   all three `ON DELETE CASCADE` foreign keys

So the migration is no longer only rehearsed locally — it has been applied to a real
Railway Postgres over the network, against the real 54-table schema, and verified.

Two caveats that are true of this run:

- **The database is empty of rows.** The schema is correct; nothing exercised it with
  real data or volume. `verify` reported 0 devices, empty outbox, 0 receipts.
- **TLS is unverified.** Railway's proxy is not an RDS endpoint, so the bundled Amazon
  CAs cannot verify it, and no `DATABASE_CA_CERT` was supplied. The connection is
  encrypted against passive capture but not against interception. Fine for a staging
  bring-up; for anything carrying real customer data, set `DATABASE_CA_CERT` to
  Railway's CA. The app already logs this each boot.

### 1.4 Verified on a real handset

**Nothing has reached a device.** But with the account token (`EXPO_TOKEN`, user
`emmynice`) two things were established against the **real Expo API**, which is stronger
than the stub the integration suite uses:

- **The send transport is real-API-correct.** `sendPushNotifications` from
  `expoPushClient.ts` was pointed at the actual `exp.host` with the account token and sent
  to a well-formed but unregistered token. Expo authenticated the send, accepted the
  request shape, and returned a genuine `DeviceNotRegistered` — which `dispositionForCode`
  mapped to `disable_token`, exactly as the unit tests assert against synthetic data. So
  the auth header, the request format, and the error taxonomy are confirmed against
  production Expo, not just a local stub.
- **The project is real and matches.** The token sees `@paypulse-ng/pulsepay`, id
  `2d2fbbfd-…c89c40`, which is the id in `app.json`.

**Android push credentials are now configured on the Expo project.** The FCM V1
service-account key (`firebase-adminsdk-fbsvc@pulsepay-9b2e2…`, key id `44edc731-…`) was
registered and attached to the `ng.com.pulsepay.app` Android app credentials, verified
from a fresh read. With `google-services.json` wired into the build, the Android
delivery path is complete on the credential and configuration side.

**A notification still has not reached an Android device**, because delivery additionally
needs all three of:

1. **An installable build.** `eas build -p android --profile preview` produces an APK
   that includes `google-services.json` and `expo-notifications`. Not yet run — it spends
   EAS build credits, so it is held for an explicit go-ahead.
2. **A physical device** to install it on and drive checks 3, 5 and 7.
3. **The api-server running on staging** — this branch's code, reachable by the device,
   pointed at the migrated database. That is a Railway deploy, not something doable from
   here.

**iOS delivery is still fully blocked**: the project has no APNs push key (`pushKey: []`)
and one needs an Apple Developer account.

### 1.5 Blocked by account or infrastructure access

| Blocked | Needs | Consequence while blocked |
|---|---|---|
| ~~Migration against staging~~ | ~~a reachable staging `DATABASE_URL`~~ | **DONE — see §1.3** |
| ~~Android FCM credentials~~ | ~~Firebase project + service-account key on Expo + `google-services.json`~~ | **DONE — FCM V1 key `44edc731-…` registered, `google-services.json` wired** |
| Android delivery (checks 3, 5, 7 on Android) | an EAS build installed on a device, plus the api-server running on staging | credentials are ready; only a build + device + running server remain |
| iOS delivery (checks 3, 5, 7 on iOS) | an Apple Developer account → APNs key on the Expo project, plus the Team ID for Universal Links | the project has no iOS push key (`pushKey: []`) |
| A physical handset | any real device running a dev/preview build | checks 3, 5, 7 are hardware-only and cannot be simulated |
| Authenticated sends from the server | `EXPO_ACCESS_TOKEN` set on the api-server service | sends work, but anyone who learns a token could also send. (The token has been proven valid for sending — it just needs to live in the server's environment, which cannot be set from here.) |
| Android App Links | Play App Signing SHA-256 | `assetlinks.json` answers 404; links open the browser |
| iOS Universal Links | Apple Team ID | `apple-app-site-association` answers 404; links open Safari |

### One defect the database found

The backoff was off by one. `nextAttemptDelayMs` indexed `BACKOFF_MS[attempts]`, and
since `attempts` is never 0 once a failure has been recorded, **the 1-minute first retry
never happened** — the first retry waited 5 minutes and the 10-hour step was unreachable.

The unit test passed throughout, because it asserted `nextAttemptDelayMs(0) === 60_000`:
an input production never produces. Only driving the real path through a database
exposed it. Fixed, and the unit test now asserts real failure counts.

---

## 1a. Four values that must be supplied, and are not invented here

Nothing below is guessable, and a wrong value for any of them fails in a way that looks
like a product bug rather than a configuration one. They are listed first because three
of them block the checks in §5.

| Value | Where it goes | Blocks | Status |
|---|---|---|---|
| **EAS project id** | `app.json` → `expo.extra.eas.projectId` | push entirely — no token can be issued | **set** — `2d2fbbfd-…c89c40` |
| **`EXPO_ACCESS_TOKEN`** | server environment | nothing; push sends without it, unauthenticated | **needed** — Expo dashboard → Access tokens |
| **`ANDROID_APP_CERT_FINGERPRINTS`** | server environment | Android App Links | **needed** — Play Console → App signing → **App signing key** SHA-256 |
| **`APPLE_APP_TEAM_ID`** | server environment | iOS Universal Links | **needed** — Apple Developer → Membership |

### The EAS project id is set, and how that was checked

It has to be maintained **by hand**: `eas build:configure` will not write it, because this
app uses a dynamic config (`app.config.ts`) and Expo refuses to modify one. A future edit
could therefore drop it silently, so three tests in `lib/__tests__/appConfig.test.ts` pin
it — present, UUID-shaped, and surviving the dynamic config.

Worth knowing where it actually travels, because it is **not** in the native projects and
**not** in the JS bundle — looking in either and finding nothing is misleading rather than
alarming. `expo-constants` generates a serialized `app.config` asset **during the native
build**: on Android via the `createExpoConfig` Gradle task in
`expo-constants/scripts/get-app-config-android.gradle`, which is marked always
out-of-date so it regenerates every build, and on iOS via `get-app-config-ios.sh`. That
asset is what populates `Constants.expoConfig` at runtime, and it is what
`lib/notifications.ts` reads.

Verified by running that generator directly — the same command Gradle and Xcode invoke:

```bash
node node_modules/expo-constants/scripts/getAppConfig.js "$PWD" ./out
# out/app.config → extra.eas.projectId = 2d2fbbfd-38b4-499d-ab93-2dcae2c89c40
```

Confirmed under both a default and a `production` profile, with the correct
`aps-environment` in each.

## 2. Environment variables to set

None of these are in the repository, and two of them cannot be, because they are issued
by Google and Apple.

| Variable | Needed for | Where to get it |
|---|---|---|
| `EXPO_ACCESS_TOKEN` | Authenticating push sends | Expo dashboard → Account → Access tokens |
| `ANDROID_APP_CERT_FINGERPRINTS` | `assetlinks.json` | **Play Console → App signing → App signing key certificate → SHA-256.** See the warning below. |
| `APPLE_APP_TEAM_ID` | `apple-app-site-association` | Apple Developer → Membership → Team ID (10 uppercase alphanumerics) |

All three are reported by `GET /api/diag/readiness`, which names the missing variable and
what it breaks. Check it after the first deploy rather than assuming.

Push **sends without** `EXPO_ACCESS_TOKEN`. It should still be set: without it Expo
accepts a send from anyone who knows a device token, and tokens are not secrets — they
travel through our own API.

### The Android fingerprint has a trap in it

Use the certificate **Google Play App Signing** uses, not your upload certificate.

When Play re-signs your app — which it does by default — the certificate on the device is
Play's, not the one you uploaded with. Publishing the upload certificate's fingerprint
produces the hardest version of this bug to notice: **App Links verify on a sideloaded
build and fail on the store build.** Every local test passes and every real customer's
links open a browser.

Read the value from the Play Console, not from your keystore.

`ANDROID_APP_CERT_FINGERPRINTS` accepts several values separated by commas, semicolons or
whitespace, so an upload certificate and Play's can both be listed during a key rotation.
Format is 32 colon-separated hex bytes, exactly as the Play Console prints it. Case does
not matter; it is normalised.

A value that is present but malformed is treated as **absent**, and the reason is logged.
That is deliberate: Android caches a failed verification, so serving a wrong fingerprint
is worse than serving none — the cached failure outlives the fix.

---

## 3. iOS `aps-environment` — resolved

`app.config.ts` now computes the entitlement from `EAS_BUILD_PROFILE`. Verified by
generating an Xcode project for each profile and reading
`ios/PulsePay/PulsePay.entitlements`:

| `EAS_BUILD_PROFILE` | Entitlement | Signed with |
|---|---|---|
| unset (local `expo run:ios`) | `development` | development profile |
| `development` | `development` | development profile |
| `ios-simulator` | `development` | none — inert, no push token on a simulator |
| `preview` | **`production`** | **distribution profile (ad-hoc)** |
| `production` | `production` | distribution profile (App Store) |

The `preview` row is the one worth understanding. **Ad-hoc is a distribution profile**, so
an internal-tester build talks to *production* APNs, exactly like a store release. Reading
"not the production profile" as "development" is the natural assumption and it is wrong
for two of the four profiles — it would mean push silently never arriving for internal
testers, and TestFlight refusing the upload.

`withNotificationMode` **throws** if the `expo-notifications` plugin is missing from
`app.json`, rather than appending it or passing the list through. A silent no-op is the
exact failure the file exists to prevent: the build succeeds, the entitlement stays at the
plugin default, and nobody finds out until Apple rejects the upload.

### One consequence of a dynamic config

`app.config.ts` means `eas build:configure` **cannot write the EAS project id
automatically** — Expo refuses to modify a dynamic config. It is therefore set by hand in
`app.json` under `extra.eas.projectId`, and pinned by tests because a future edit could
drop it without any visible failure. See §1a for where it travels and how that was
verified.

---

## 4. Running the migration against staging

Three commands. The middle one is the only thing that writes.

```bash
cd artifacts/api-server

# 1. Rehearse locally first — real 54-table schema, throwaway database.
pnpm run rehearse:push-migration

# 2. Apply. Prints the target and what it will drop before doing anything.
DATABASE_URL='postgres://…staging…' pnpm run migrate:push

# 3. Verify. READ ONLY — safe against staging or production.
DATABASE_URL='postgres://…staging…' pnpm run verify:push-schema
```

Step 3 prints a checklist and exits non-zero if anything is wrong. It checks more than
"the tables exist": a `push_devices` **without** a UNIQUE index on `token` alone looks
perfectly healthy and silently breaks the shared-handset case, so that is called out by
name with the consequence spelled out.

Both scripts reuse the app's own `dbConfig`, so TLS against RDS resolves exactly as it
does in the server — including the bundled CA bundle. A verifier that could not reach the
database the app reaches would be worse than useless.

### Why apply it as its own step

The migration also runs at boot, so a deploy applies it unattended. Doing it explicitly
first is better for three reasons:

- **It is deliberately non-fatal.** Push is not a money path, so a failure logs and the
  server keeps serving. Run as its own step it gives a real exit code and a real error,
  instead of a line in a boot log that may already have rotated.
- The schema is in place *before* the new code arrives, rather than the two racing.
- It can be pointed at staging from a laptop without starting an API server or running
  the other twenty migrations.

### What it drops

`push_subscriptions`. Intended — nothing reads it any more — but it is a destructive
statement, so `migrate:push` names it before doing anything. Its rows were browser
subscriptions that were already worthless: with no VAPID keys configured the server
generated an ephemeral pair on every boot, invalidating every stored subscription on each
deploy.

---

## 4a. Notes on the migration itself

`artifacts/api-server/src/migrate_push_devices.ts`. Registered in `app.ts` and executed at
boot, alongside the others.

Creates `push_devices`, `push_outbox`, `push_receipts`, then
`DROP TABLE IF EXISTS push_subscriptions`.

Two properties to know:

- **Idempotent.** Every statement is `IF NOT EXISTS` / `IF EXISTS`, so it is safe on a
  fresh database or one already migrated. `IF EXISTS` on the drop is not defensive
  padding: no migration ever created `push_subscriptions`, so it exists in some
  environments and not others.
- **Not fatal.** Unlike the five migrations that guard money — idempotency, fraud
  monitoring, card encryption, the biller's uniqueness index, the lockout columns — a
  failure here logs and the server continues serving. An account that cannot send a
  notification still holds the customer's money correctly, and refusing to boot would
  turn a silent notification into a total outage.

**Because it is not fatal, a failure is quiet.** After the first deploy, read the log for
either of:

```
[Push] push_devices, push_outbox, push_receipts ready; push_subscriptions dropped.
Push devices migration failed — notifications will not be delivered, continuing to serve
```

Do not assume the first one appeared.

---

## 5. The seven post-deployment checks

In order. Each is marked with what the integration suite already establishes, so the
remaining work on deploy day is only what genuinely needs the real environment.

| Check | Covered by `run-push-integration.sh` | Still needs production |
|---|---|---|
| 1. Migration ran | yes, against PG 18.4, twice | run it against the real database |
| 2. Configuration reported | no | needs the real env vars |
| 3. A real device registers | no | needs a handset and a real Expo project |
| 4. Shared handset | **yes** | confirm with two real accounts |
| 5. One real card spend | yes, with a stub Expo | confirm a notification actually arrives |
| 6. Replay — no duplicate | **yes** | confirm with a real provider replay |
| 7. Uninstall → DeviceNotRegistered | **yes**, receipt aged not waited | confirm with a real uninstall and a real 15-minute wait |

Run it first, so deploy day starts from a known-good transport:

```bash
cd artifacts/api-server && ./scripts/run-push-integration.sh
```

### 1. The migration ran

```sql
\d push_devices
\d push_outbox
\d push_receipts
SELECT to_regclass('push_subscriptions');   -- expect NULL
```

Then confirm the two indexes the application's correctness depends on:

```sql
SELECT indexname FROM pg_indexes WHERE tablename IN ('push_devices','push_outbox');
-- expect idx_push_devices_token (UNIQUE) and idx_push_outbox_dedupe (UNIQUE)
```

### 2. Configuration is reported

```bash
curl -s https://pulsepay.com.ng/api/diag/readiness | jq '.checks.pushNotifications, .checks.androidAppLinks, .checks.appleUniversalLinks'
```

### 3. A real device registers

Open the app, enable notifications in Settings, then:

```sql
SELECT user_id, platform, disabled_at FROM push_devices ORDER BY created_at DESC LIMIT 5;
```

The settings row should read **"On for this device"**. If it says "Allowed, but this
device could not be registered", permission was granted and no token was obtained. The
project id is set, so the likely causes now are a simulator, or push credentials not yet
generated for the Expo project — check the device log for
`[notifications] no EAS project id`, which would mean the config asset did not reach the
build, versus a generic token error, which points at credentials.

### 4. Shared handset — the reassignment test

**The data-leak test. Do not skip it.**

1. Sign in as user A on a device. Confirm one `push_devices` row owned by A.
2. Sign out. Sign in as user B **on the same device**.
3. Query again.

```sql
SELECT user_id, token FROM push_devices WHERE token = '<the token>';
```

**Expect exactly one row, owned by B.** Two rows, or one row still owned by A, means the
`UNIQUE (token)` constraint is not in place — and user B's phone would be delivered user
A's transaction alerts.

Then confirm the sign-out path independently: sign out and check the row is **gone**
(`logout` calls `DELETE /api/push/expo-token` before clearing the session).

### 5. One real card spend

Drive a card-spend webhook, or make a real card transaction.

```sql
SELECT id, dedupe_key, status, attempts, last_error FROM push_outbox ORDER BY id DESC LIMIT 5;
```

Expect **one** row, `status` moving `pending → sent` within about a minute (the drain runs
every 60s), and a notification on the handset. Then:

```sql
SELECT ticket_id, token FROM push_receipts ORDER BY created_at DESC LIMIT 5;
```

A ticket should be present, and gone within ~30 minutes once its receipt resolves.

### 6. Replay the same webhook — no duplicate

Send the identical webhook payload again.

Expect **no second `push_outbox` row** and **no second notification**. Suppression is
enforced twice independently: `card_webhook_events` stops the handler re-running, and
`UNIQUE (push_outbox.dedupe_key)` stops a second enqueue even if it did.

Also confirm the money did not move twice — the card balance and `card_transactions`
should be unchanged. That is pre-existing behaviour, but this is the moment to see it.

### 7. Uninstall, then send — `DeviceNotRegistered`

**The path the old implementation never executed correctly.** Its cleanup called
`deletePushSubscription("")` with an empty user id against a query filtering
`WHERE user_id = ''`, so it never deleted anything and the table only grew.

1. Note the device's token.
2. **Uninstall the app.**
3. Trigger a notification for that user.
4. The send will report success — this is expected, and is the whole reason receipt
   polling exists. `DeviceNotRegistered` arrives in the *receipt*, not the send response.
5. Wait for a receipt poll (30 min; `RECEIPT_MIN_AGE_MS` is 15 min).

```sql
SELECT token, disabled_at, disabled_reason FROM push_devices WHERE token = '<the token>';
-- expect disabled_at set, disabled_reason = 'DeviceNotRegistered'
```

Then confirm the disabled device is excluded from the next send: trigger another
notification and check no message is attempted for that token.

### And once both deep-link values are set

```bash
curl -sI https://pulsepay.com.ng/.well-known/assetlinks.json
curl -sI https://pulsepay.com.ng/.well-known/apple-app-site-association
```

Both must return **200** with `content-type: application/json`, and **no redirect**.
Before the variables are set they correctly return 404 — which is the honest answer,
meaning "this domain declares no association". What must never appear is a **200 with
HTML**: that was the old behaviour, where `serveStatic`'s catch-all answered both URLs
with the SPA shell and the verifiers received a success status and a non-JSON body.

Then tap a real `https://pulsepay.com.ng/app/...` link on each platform and confirm it
opens the app rather than a browser. Android verification can be inspected with:

```bash
adb shell pm get-app-links ng.com.pulsepay.app
```

---

## 6. Things deliberately left alone

- **The card-issuer money path is unchanged.** The notification is the last statement in the
  branch, after the idempotency gate, the balance update and the ledger insert. It is
  `void`ed, opens no transaction, takes no lock, makes no network call, and `notifyUser`
  cannot throw — which matters because an escaping rejection would answer 500, and the issuer
  retries a 500, turning a notification failure into repeated webhook deliveries against
  an already-moved balance. Five tests in
  `notifications/__tests__/webhook-notification-isolation.test.ts` assert that
  arrangement, because it is a property of *placement* that no unit test of `notifyUser`
  could observe.
- **The outbox insert stays outside the money transaction.** Inside it would be atomic,
  but a notification failure would roll back the debit. A missed notification is possible
  and is preferred over a failed debit.
- **Browser push is gone and is not coming back as a parallel path.** In-app
  notifications still work everywhere via `GET /api/notifications`. If browser push is
  wanted again it belongs behind `notifyUser` as a second transport, which is the point of
  routing everything through one function.
- **`public/sw.js` is a self-unregistering stub, not deleted.** Deleting it uninstalls
  nothing: a 404 on the script leaves the last-fetched version installed, so every past
  visitor would keep a dead worker indefinitely. Once deployed long enough for active
  browsers to pick it up, the file can be removed for real.

---

## 7. Running the integration suite

```bash
cd artifacts/api-server
./scripts/run-push-integration.sh              # all 20
./scripts/run-push-integration.sh -t "shared"  # one group
```

It starts its own PostgreSQL on port 55432, creates a throwaway database, runs the gated
suite and stops the server. It touches nothing else — the data directory is created fresh
and removed, and `DATABASE_URL` is exported only for the child process.

It needs the postgres binaries on `PATH`. On Amazon Linux:

```bash
dnf install -y postgresql18-server postgresql18
```

The suite is gated behind `PUSH_INTEGRATION_DB=1`, so the ordinary `pnpm test` still
needs no database — it reports the 20 as skipped.

### Two things worth knowing if you edit it

**Every test calls `reset()` as its first line**, rather than relying on a `beforeEach`.
An earlier version truncated in an outer hook while nested hooks inserted the device each
test needed, so setup depended on hook nesting and the suite failed in different
combinations on different runs. Flaky failures that look like product bugs are worse than
no tests.

**Tests drain through `drainNow()`**, which nudges `next_attempt_at` a couple of seconds
into the past first. `notifyUser` inserts with `DEFAULT now()` — the PostgreSQL clock —
and the worker claims rows against a JavaScript `Date`; enqueueing and draining in the
same breath sits exactly on that boundary, and the row was sometimes skipped. In
production the cron tick arrives up to a minute later, so it cannot happen there. The one
test that needs a row *not* to be due calls `drainOutbox` directly, and says so.

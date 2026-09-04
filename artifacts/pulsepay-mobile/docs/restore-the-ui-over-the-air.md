# Getting the app's UI back on the phone

> ## ✅ RESOLVED — 4 September, and the cause was not the code
>
> `be529990` (#294) ran fine. `91ed7a5a` (#299) was reported as crashing. `git diff` between those
> two commits for the mobile app is **empty** — they shipped byte-identical JavaScript. Identical
> code cannot both work and crash, so the bundle was never the variable.
>
> The mechanism is the two-launch apply cycle described in Step 3 below. After the first emergency
> rollback the phone was running the **embedded v20 bundle**, so the launch after publishing
> `91ed7a5a` still showed the OLD design. That was correctly reported as wrong and incorrectly read
> as a crash, which triggered a second rollback and pinned the phone there.
>
> The only genuine crash was `b9e014ee` — the floating dock (#295), removed in #299 and still gone.
>
> Channel `preview` now serves `eaf9d9f5`, a republish of `be529990`. **Close and reopen the app
> twice.** Full analysis in `.kiro/steering/HANDOVER.md` §1.

Written because the owner's phone is currently showing the app as it looked on **3 September at
19:32**, and every screen built since then is invisible on it. This explains why, and what to run.

**You do not need to install a new app to get the UI back.** That claim was wrong.

---

## Why the UI disappeared

Nothing was reverted in the code. `main` has every improvement. What happened is on the *delivery*
side.

An over-the-air (OTA) update ships JavaScript to the installed app. The phone runs whichever bundle
it was last told to run. It was told to run **the bundle compiled inside the v20 APK** — the one
from 3 September, 19:32 — by this command:

```
eas update:roll-back-to-embedded
```

That command does **not** undo the last update. It discards *every* update and pins the app to the
bundle inside the binary. So the phone went back to 19:32 and stayed there. Everything after that
point — the bank-transfer redesign, Add Money, the bill screens, electricity, the support centre,
the dashboard, and everything from this session — is present in `main` and absent from the phone.

That is the whole reason the design "went back". It is a one-line channel change, not a lost build.

## Why "you have to download another app" was wrong

The proof is your own experience. On the evening of 3 September you watched the new UI arrive on the
phone you already had. Those updates (#279–#289) were pure JavaScript, published while
`versionCode` was still 20, so they matched the installed binary's runtime and landed normally.

A new APK is only required for **native** code. Exactly three native packages were added after the
v20 build:

| package | what it was for | needed for the UI? |
|---|---|---|
| `expo-application` | a device id that survives reinstalling | no |
| `expo-crypto` | hashing that id | no |
| `expo-navigation-bar` | the *button* colour in the Android nav bar | no |

None of them draw a screen. All three have been removed from the OTA path (#312), and what they
were for is recorded in `lib/nativeBinaryContract.ts` to be restored with the next build.

So the UI can go back over the air. A new APK is still *worth* building — see the end of this file —
but it is not what is standing between you and your screens.

## What went wrong on 3 September, precisely

Two mistakes, six minutes apart, both now covered by tests:

1. **`versionCode` was bumped 20 → 21 without building an APK** (#290). The `runtimeVersion` policy
   is `nativeVersion`, so every update published after that was tagged for runtime `1.0.0(21)` — a
   runtime no phone has. Updates stopped arriving with no error and no crash. Reverted in #291.
2. **Three native modules were added** (#290) to an app whose newest binary did not contain them.
   #291 wrapped them in `try`/`catch`, which is correct as far as it goes, and the app still crashed
   on launch. #312 removed the references entirely instead — a guard still puts the module in the
   bundle, and the bundle was what was failing.

`lib/__tests__/nativeBinaryContract.test.ts` now fails on either mistake.

---

## Restoring it

These need the Expo account. **They cannot be run from the agent sandbox** — there is no Expo
credential there (`eas whoami` reports "not logged in"), which is why this is a document and not
something already done.

Run from `artifacts/pulsepay-mobile`.

### Step 1 — see what the phone is actually being served

```
npx eas-cli@latest channel:view preview
npx eas-cli@latest update:list --branch preview --limit 20
```

The newest Android entry on `preview` should currently be the roll-back-to-embedded directive. Note
the **group id** of the newest update from *before* that rollback — that is the last bundle known to
have worked, and it will be one of #279–#289.

### Step 2 — publish the current code

`main` is well past the state that crashed, and #312 removed the modules that could not survive the
trip:

```
npx eas-cli@latest update --branch preview --message "Restore UI: current main, no native deps"
```

Two things to check before running it, both of which a test now enforces — but check anyway:

- `app.json` → `android.versionCode` is **20**. If it is anything else the update goes to a runtime
  no phone has and nothing will arrive.
- `pnpm --filter @workspace/pulsepay-mobile run test` passes, which includes the contract test.

### Step 3 — watch it land

Fully close the app and reopen it. `checkAutomatically` is `ON_LOAD` with
`fallbackToCacheTimeout: 0`, so the app **downloads in the background and applies the new bundle on
the NEXT launch.** That means:

> Close and reopen **twice**. Once to fetch, once to run.

This is not a bug and it is deliberate: an update is never applied mid-session, because a restart in
the middle of a transfer is worse than seeing a new screen one launch later.

### If it crashes again

**Do not publish another update to find out why.** That costs an outage per attempt, which is how
the last two days went.

1. Roll back: `npx eas-cli@latest update:republish --group <the good group id from step 1>`.
   Be patient about propagation — it is not instant.
2. **Do not use `update:roll-back-to-embedded`.** That is what erased the design in the first place;
   it discards everything, not just the bad update.
3. Then look at the server. `#309` changed the diagnostics so that launch failures are queued on the
   device and only deleted once the server confirms them — so the launch that *works* after a
   rollback flushes every failure that came before it. Look for `client_error` rows with
   `kind='launch_failed'`; the `route` field carries the stage the launch died at
   (`launch:js_loaded`, `launch:fonts_ready`, `launch:pinning_started`, …).

   Before #309 this was impossible: the report was sent by the next launch, which also died, having
   already overwritten the evidence. Zero reports was guaranteed and told nobody anything. **That is
   why the crash was never diagnosed, and it is fixed now.**

---

## Still worth building a new APK

Not for the UI — for these:

- **16+ mobile commits sit only as an OTA bundle on a binary from 3 September.** Any future rollback
  drops the phone all the way back to that date again. A fresh APK makes today's code the floor.
- The reinstall bug: a customer who reinstalls looks like a new device, which trips the ₦20,000 /
  24-hour ceiling and an email OTP. Fixing it needs `expo-application` and `expo-crypto`, i.e. a
  build.
- The nav-bar button colour needs `expo-navigation-bar`.

When that build happens, in the same commit:

1. Set `SHIPPED_VERSION_CODE` in `lib/nativeBinaryContract.ts` to the new `versionCode`.
2. Add the newly-compiled modules to `MODULES_IN_BINARY`.
3. Restore the entries listed in `DEFERRED_UNTIL_NATIVE_BUILD` and delete them from that list.

The contract test will tell you if you miss any of it.

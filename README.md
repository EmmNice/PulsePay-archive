# PulsePay Android test build

**Download `PulsePay-v1.0.0-vc4-arm64.apk` from the file list above, on your phone.**

This branch exists only to deliver that file. It has no connection to `main` and no
source code in it. Delete the branch when you no longer need the build.

## Install

1. Open this page on your Android phone
2. Tap `PulsePay-v1.0.0-vc4-arm64.apk`, then the download button
3. Open the downloaded file
4. Android will warn about installing from an unknown source. That is expected for any
   app not coming from the Play Store — allow it for your browser, then install.

## What this build is

| | |
|---|---|
| Package | `ng.com.pulsepay.app` |
| Version | 1.0.0 (versionCode 4) |
| Size | 51.6 MB |
| CPU | arm64-v8a (every current Android phone) |
| targetSdk | 36 |
| Backend | https://pulsepay.com.ng |
| Built from | `main` @ `78b4f89` |

It is a genuine **release** build. Metro bundled the JavaScript and Hermes compiled it
to bytecode — the bundle inside the APK starts with the Hermes magic number, so this is
not a debug build loading code from a laptop. If the app were broken at the bundle
level it could not have been built.

## What this build is NOT

**Do not publish this file.** It is signed with the Android *debug* key that ships with
the generated project, not with a private keystore.

Before you publish, a real developer needs to generate a release keystore, and then
never lose it — Google Play ties your app's identity to that key permanently. If it is
lost you cannot update your own app; you have to publish a new listing under a new
package name and ask every user to reinstall.

## Worth checking first

The faults that were reported, and what should now happen:

| Screen | Before | Now |
|---|---|---|
| Home | "Verify to get your account number" for everyone | Your account number, or a specific reason with something to tap |
| Buy Airtime | Red "Your transaction PIN is required." and no way forward | A PIN keypad appears after you tap Buy |
| Data / Electricity / Cable | Same fault | Same fix |
| Card → Connected Subscriptions | Netflix, Spotify, ChatGPT Plus | Gone |
| Card → Card PIN | Back silently threw the PIN away | Asks whether to discard |
| Card → Card PIN | Could be set to your transaction PIN | Refused, with the reason |
| Security | "Not set" even with a PIN set | Correct |

**Bank transfer may still not show the recipient's name.** That one is waiting on a
question with 9PSB — see `artifacts/api-server/docs/9psb-open-questions.md` on `main`.

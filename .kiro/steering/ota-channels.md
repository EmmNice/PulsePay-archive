# Publishing mobile OTA updates

Always publish with:

```
cd artifacts/pulsepay-mobile && pnpm ota "what changed, in the customer's terms"
```

Never run `eas update --branch <one branch>` by hand.

## Why

A build reads **only its own channel**. `eas.json` maps them like this:

| build profile | channel | branch | who holds it |
|---|---|---|---|
| `preview` | `preview` | `preview` | testers, side-loaded APK (`distribution: internal`) |
| `production` | `production` | `production` | store builds (`distribution: store`) |

Publishing to one branch reaches one audience, and **nothing reports that the other was missed** — the CLI prints `Published!` either way.

That silence caused a real day-long failure: six OTA updates were published to `production` while the phone doing the testing ran a `preview` APK. Every fix was correct and none of it arrived. The tester kept re-reporting a Cards biometric bug that had already been fixed, because the JS carrying the fix was on a channel their build never reads. Diagnosis only became possible from a screenshot of the in-app **Connection check** screen, which showed `Update channel: preview` and a bundle 15 hours old.

`scripts/ota.sh` publishes to every channel that can have installed builds, so the audience holding the phone cannot be the one that gets missed.

## Confirming a device actually received an update

Ask for the in-app **Settings → Connection check** screen and compare **Bundle published** with the publish timestamp. That screen also reports **Update channel** and **Update runtime**, which is what identifies a channel mismatch.

An OTA only applies to builds whose **runtime version** matches (`runtimeVersion.policy: nativeVersion`, so it tracks the native build number — currently Android `1.0.0(22)`, iOS `1.0.0(1)`). A native-level change needs a new build, not an OTA.

## Before concluding a mobile fix "did not work"

Check the delivery path before re-debugging the code:

1. Which channel is the device on? (Connection check)
2. Does the newest update on that channel's branch include the fix? (`eas update:list --branch <channel>`)
3. Does its runtime version match the device's? (An OTA on `1.0.0(1)` never reaches a `1.0.0(22)` build.)

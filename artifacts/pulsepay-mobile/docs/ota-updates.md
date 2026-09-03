# Over-the-air updates

## Why this exists

Every JS change used to need a full native APK. During one EAS outage that meant
build queues of five hours or more, and nothing reached a device in between — so a
one-line copy fix and a native dependency bump cost exactly the same to ship.

`expo-updates` decouples them. A JS/asset change now publishes in seconds; only a
change to native code still needs a binary.

## Shipping a JS change

```sh
cd artifacts/pulsepay-mobile
EXPO_TOKEN=… EAS_NO_VCS=1 npx eas-cli@latest update --branch preview \
  --message "what changed"
```

The installed app checks on launch, downloads in the background, and applies the
update **on the next launch**.

## The three configuration choices, and why

### `runtimeVersion.policy: "nativeVersion"`

An update must never reach a binary that cannot run it. If a JS bundle references a
native module the installed APK does not contain, the app crashes on launch — and
because updates apply at launch, it crashes again on the retry.

`nativeVersion` derives the runtime from `version` + `android.versionCode`, e.g.
`1.0.0(19)`. An update published from versionCode 19 is only ever served to a build
made from versionCode 19.

The alternatives were considered and rejected:

| policy | verdict |
|---|---|
| `appVersion` | **Unsafe here.** It reads `version`, which is `"1.0.0"` and has not changed across nineteen builds. Adding a native module would not change it, so an incompatible update would be served. |
| `fingerprint` | **Correct in principle, does not work in this repo's build setup.** It hashes the native layer, which is strictly better than trusting a version number. But EAS recomputes the fingerprint server-side and compares it to the CLI's local one, and builds here run with `EAS_NO_VCS=1`, so the two see different file sets and the hashes never match. Two builds failed with `Difference between local and EAS fingerprints` before this was traced. If the build ever moves to a VCS-based archive, `fingerprint` is the better choice and should be revisited. |
| `nativeVersion` | **Chosen.** Its guarantee depends on `versionCode` being bumped for every native build — a convention rather than a hash. That convention is already absolute here: Google Play refuses a duplicate `versionCode`, and every build in this project's history has bumped it. |

**The rule that follows from this: if you add or upgrade a native dependency, bump
`android.versionCode`.** Not bumping it is the one way to defeat this protection.

### `fallbackToCacheTimeout: 0`

Never block the splash screen on a network round trip. The update downloads in the
background and applies on the next launch.

The alternative — waiting for a new bundle before rendering — adds the customer's
connection latency to every cold start, on a payment app used on Nigerian mobile
data. It also means a bundle could swap **during** a session; applying at launch
guarantees the code cannot change under somebody who is mid-transfer.

### `channel` per build profile

`preview` → `preview`, `production` → `production`, both dev profiles →
`development`. Without a channel, `eas update` has nowhere to publish and the
installed binary has nothing to poll.

Channels also keep the two audiences apart: publishing to `preview` cannot reach a
store build.

## What OTA cannot ship

- new or upgraded **native** modules
- anything in `app.json` that affects the native project — permissions, plugins,
  `googleServicesFile`, splash configuration
- `versionCode` / `version` themselves

All of these need `eas build`.

## If a build fails in the `Configure expo-updates` phase

The GraphQL error is unhelpful — it only says to read the phase log. Fetch it:

```sh
node -e "
const zlib=require('zlib');
(async()=>{
  const r = await fetch('https://api.expo.dev/graphql',{method:'POST',
    headers:{'Content-Type':'application/json','Authorization':'Bearer '+process.env.EXPO_TOKEN},
    body: JSON.stringify({query:'query{ builds { byId(buildId:\"<BUILD_ID>\"){ logFiles } } }'})});
  const url=(await r.json()).data.builds.byId.logFiles[0];
  const ab=Buffer.from(await (await fetch(url)).arrayBuffer());
  console.log(zlib.gunzipSync(ab).toString('utf8'));
})();"
```

The log is **gzipped newline-delimited JSON**; the human text is in each line's
`msg`. Both failures during setup were only diagnosable this way:

1. `expo doctor` failing 17/18 on *"packages match versions required by installed
   Expo SDK"* — installing `expo-updates` re-resolved the tree and surfaced three
   pre-existing patch drifts. Fixed with `npx expo install --fix`. Worth running
   `npx expo-doctor` locally before any build, since EAS runs it as a gate.
2. `Difference between local and EAS fingerprints` — the `fingerprint` policy, see
   the table above.

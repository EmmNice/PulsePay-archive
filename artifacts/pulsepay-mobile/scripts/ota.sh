#!/usr/bin/env bash
#
# Publish an OTA update to EVERY channel that has installed builds.
#
# ── WHY THIS SCRIPT EXISTS ────────────────────────────────────────────────────
#
# There was no publish script, so the branch was typed by hand each time — and a
# hand-typed branch is how six OTA updates went to `production` while the phone
# doing the testing was running a `preview` build. The fixes were real, the
# publishes succeeded, and none of them reached the device: the tester spent a day
# re-reporting bugs that were already fixed in JS they could not receive.
#
# The mapping that made it silent (see eas.json):
#
#   build profile `preview`    → channel `preview`    → branch `preview`
#     distribution: internal, APK. THIS is what testers side-load.
#   build profile `production` → channel `production` → branch `production`
#     distribution: store. This is what the Play Store / App Store ship.
#
# A build only ever reads its own channel. Publishing to one channel therefore
# reaches one audience, and nothing anywhere reports that the other audience was
# missed — the CLI prints "Published!" either way.
#
# So this script publishes to BOTH, always. Reaching an audience that has no
# installed builds costs nothing; missing the audience holding the phone costs a
# day. If a third channel is ever added to eas.json, add it to CHANNELS below.
#
# Usage:  pnpm ota "what changed, in the customer's terms"
set -euo pipefail

MESSAGE="${1:-}"
if [[ -z "$MESSAGE" ]]; then
  echo "usage: pnpm ota \"what changed\"" >&2
  exit 64
fi

# Every channel declared in eas.json that can have installed builds. `development`
# is excluded on purpose: those are dev-client builds that load from a local
# packager, not from a published update.
CHANNELS=(preview production)

# ── ANDROID ONLY, FOR NOW ─────────────────────────────────────────────────────
#
# There has never been a real iOS build of this app. The only one in EAS history is a
# `ios-simulator` build from 2026-08-19, internal distribution — and that profile maps
# to the `development` channel, not these two. Nothing on iOS polls `preview` or
# `production`, so an iOS update reaches ZERO devices.
#
# It was not harmful, it was misleading. Every publish printed a confident iOS block
# with runtime `1.0.0(1)` next to the Android one, which reads exactly like two
# platforms being kept in step. Android is on versionCode 22; iOS never moved off
# build number 1, which is the giveaway.
#
# WHEN YOU SHIP iOS: delete `--platform android` below. Nothing else here needs to
# change — the channel loop already covers both audiences. Bump `ios.buildNumber` in
# app.json for every native iOS build, for the same reason `versionCode` is bumped on
# Android: `runtimeVersion.policy` is "nativeVersion", so a stale build number serves
# updates to a binary that may not be able to run them.
PLATFORM_ARGS=(--platform android)

for channel in "${CHANNELS[@]}"; do
  echo ""
  echo "── publishing to branch: ${channel} ─────────────────────────────────────"
  EAS_NO_VCS=1 npx --yes eas-cli@latest update \
    --branch "$channel" \
    "${PLATFORM_ARGS[@]}" \
    --message "$MESSAGE" \
    --non-interactive
done

echo ""
echo "✓ Published to: ${CHANNELS[*]}"
echo ""
echo "  Testers on side-loaded APKs read the 'preview' channel."
echo "  Store builds read 'production'."
echo "  To confirm a device picked it up: open Settings → Connection check and"
echo "  compare 'Bundle published' against the timestamps above."

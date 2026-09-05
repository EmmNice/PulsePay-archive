#!/usr/bin/env bash
#
# Every gate CI would run, in one command, locally.
#
# ## Why this file exists
#
# GitHub Actions has never executed on this repository. Every run is created against a
# deleted placeholder workflow (`path: "BuildFailed"`, `name: ""`) and dies at
# startup_failure before any job is scheduled — the real `CI` and `Mobile build`
# workflows have zero runs. The workflow YAML is valid and Actions is enabled; the
# block is above the repository. See docs/ci-not-running.md.
#
# So until that is resolved, this script IS the CI. It runs the same gates as
# .github/workflows/ci.yml, in the same order, cheapest first, and stops at the first
# failure.
#
# Usage:
#   pnpm run verify          # everything
#   pnpm run verify --fast   # skip the production builds and the mobile bundle
#
# The gates, and what each one catches that the previous cannot:
#
#   1. lockfile    — that pnpm-lock.yaml still matches every package.json.
#   2. typecheck   — the whole workspace, libraries built first.
#   3. tests       — behaviour. A typecheck cannot tell you the logic is wrong.
#   4. builds      — a real Vite production build per target, and a real Metro+Hermes
#                    compile. Neither of the above can see a missing module, a bad
#                    dynamic require, or syntax Hermes rejects — the failures that
#                    produce an app which installs and then white-screens.
#
# Gate 1 is first because it is the cheapest and because it is the one that has actually
# taken production down. `expo-contacts` was added to the mobile package.json and the
# regenerated lockfile was left out of the commit as "unrelated". Every gate below
# passed — the dependency was installed locally, so types, tests and bundles were all
# green — and four consecutive Railway deploys then failed on
# `ERR_PNPM_OUTDATED_LOCKFILE`, because Railway builds with `--frozen-lockfile` and
# refuses to reconcile drift. The site served a stale build for ninety minutes.
#
# It runs here rather than only in CI because GitHub Actions cannot run on this
# repository at all: the Actions budget is $0, so every workflow ends in
# `startup_failure` (see the note at the top of .github/workflows/ci.yml). This script
# is therefore the ONLY gate, and it was missing the check.

set -euo pipefail

FAST=0
for arg in "$@"; do
  case "$arg" in
    --fast) FAST=1 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

cd "$(dirname "$0")/.."

# node and pnpm live under nvm and are not always on a non-login shell's PATH.
if ! command -v pnpm >/dev/null 2>&1; then
  for candidate in "$HOME"/.nvm/versions/node/*/bin; do
    [ -d "$candidate" ] && PATH="$candidate:$PATH"
  done
  export PATH
fi

command -v pnpm >/dev/null 2>&1 || {
  echo "pnpm not found. Install it, or add your node bin directory to PATH." >&2
  exit 1
}

START=$(date +%s)
STEP=0

step() {
  STEP=$((STEP + 1))
  printf '\n\033[1;36m── %d. %s\033[0m\n' "$STEP" "$1"
}

fail() {
  printf '\n\033[1;31m✗ FAILED at step %d: %s\033[0m\n' "$STEP" "$1" >&2
  exit 1
}

# ── 1. Lockfile ──────────────────────────────────────────────────────────────
# Exactly what Railway runs, so drift fails here instead of on main.
#
# `--lockfile-only` resolves and writes nothing else, so this is a second or two. It is
# deliberately NOT `pnpm install`: installing would happily FIX the drift on this
# machine and stay silent, which is how the problem stayed invisible locally while the
# deploy kept failing.
step "Lockfile matches every package.json"
if ! pnpm install --frozen-lockfile --lockfile-only >/dev/null 2>&1; then
  printf '\033[1;31m  pnpm-lock.yaml is out of date with a package.json.\033[0m\n' >&2
  printf '  Run: pnpm install --lockfile-only   then COMMIT pnpm-lock.yaml.\n' >&2
  printf '  Railway builds with --frozen-lockfile and will refuse this.\n\n' >&2
  # Show the specifiers that differ — the message pnpm gives is the useful part.
  pnpm install --frozen-lockfile --lockfile-only 2>&1 | tail -12 >&2 || true
  fail "lockfile drift"
fi

# ── 2. Types ─────────────────────────────────────────────────────────────────
# `typecheck:libs` first and separately, because it BUILDS the lib/* project
# references. Without it api-server fails with TS6305 ("output file has not been built
# from source file"), which is a confusing error with nothing to do with the change
# under test.
step "Typecheck (libraries, then every app)"
pnpm run typecheck || fail "typecheck"

# ── 2b. Dependency vulnerabilities (SCA) ─────────────────────────────────────
# Scoped to PRODUCTION dependencies at CRITICAL, matching the CI gate exactly so the
# local and remote answers cannot disagree. `--prod` excludes build tooling because a
# vulnerability in the mobile CLI is not in the deployed artifact, and `critical` rather
# than `high` because the ~28 highs in the production tree today are transitive through
# expo → @expo/cli and cannot be fixed here — a gate that is red on the day it ships is a
# gate people learn to ignore. Policy: docs/security/dependency-policy.md
step "Dependency audit (production, critical)"
pnpm audit --prod --audit-level critical || fail "dependency audit: a CRITICAL advisory affects a production dependency"

# ── 3. Behaviour ─────────────────────────────────────────────────────────────
step "Tests (api-server, web, mobile)"
pnpm -r --if-present run test || fail "tests"

if [ "$FAST" -eq 1 ]; then
  printf '\n\033[1;33m⚠ --fast: skipped the production builds and the mobile bundle.\033[0m\n'
  printf '  Those are the only gates that catch a missing module or syntax Hermes rejects.\n'
  printf '  Run without --fast before pushing.\n'
  printf '\n\033[1;32m✓ typecheck + tests passed in %ds\033[0m\n' "$(( $(date +%s) - START ))"
  exit 0
fi

# ── 3. It actually builds ────────────────────────────────────────────────────
# APP_TARGET is mandatory and the build refuses to guess. That refusal is deliberate:
# "unset" silently meaning "customer" is how the admin console once came to build and
# serve the customer app.
step "Web production build — customer"
APP_TARGET=customer pnpm --filter @workspace/pulsepay-web run build || fail "customer build"

step "Web production build — admin"
APP_TARGET=admin pnpm --filter @workspace/pulsepay-web run build || fail "admin build"

step "API server bundle boots"
pnpm --filter @workspace/api-server run verify:bundle || fail "api bundle"

# Metro + Hermes over the real entry point. There is no emulator here, so this is the
# strongest automated signal the mobile app is not broken — and it is still weaker than
# running it on a handset, which is worth remembering before calling a mobile change
# verified.
step "Mobile bundle compiles (Metro + Hermes)"
(
  cd artifacts/pulsepay-mobile
  rm -rf .bundle-check
  EXPO_PUBLIC_API_URL=https://pulsepay.com.ng \
    pnpm exec expo export --platform android --output-dir .bundle-check
  hbc="$(ls .bundle-check/_expo/static/js/android/*.hbc 2>/dev/null | head -1 || true)"
  if [ -z "$hbc" ] || [ ! -f "$hbc" ]; then
    echo "No Hermes bundle was produced." >&2
    exit 1
  fi
  echo "Hermes bundle: $(du -h "$hbc" | cut -f1)"
  rm -rf .bundle-check
) || fail "mobile bundle"

printf '\n\033[1;32m✓ All gates passed in %ds\033[0m\n' "$(( $(date +%s) - START ))"

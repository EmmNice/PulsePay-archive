#!/usr/bin/env bash
#
# Every gate CI would run, in one command, locally.
#
# ## Why this file exists
#
# GitHub Actions has never executed on this repository. Every run is created against a
# deleted placeholder workflow (`path: "BuildFailed"`, `name: ""`) and dies at
# startup_failure before any job is scheduled — the real `CI` and `Mobile build`
# workflows have zero runs.
#
# It is not a defect in this repository. The workflow YAML is valid (actionlint reports
# zero findings on all three files), Actions is enabled, and the repo is neither archived
# nor a fork. The cause is an account-level $0 Actions budget with "stop usage when the
# budget is reached" turned on — a limit already met before anything runs, which is an off
# switch rather than a cap. Clear it at Settings → Billing and licensing → Budgets and
# alerts: delete the Actions budget, set a non-zero amount, or turn stop-usage off.
#
# It worked if a new run reports a real name and `path: ".github/workflows/ci.yml"`:
#   gh api "repos/EmmNice/PulsePay/actions/runs?per_page=1" \
#     --jq '.workflow_runs[0] | {name, path, conclusion}'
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
#   3b. ledger     — the overspend invariant and the balance-authority constraint against a
#                    REAL multi-connection PostgreSQL.
#                    Gate 3 runs on PGlite, a single connection, which cannot express two
#                    parallel transactions — so it cannot prove the one claim that matters
#                    most. Skips loudly, never silently, when no throwaway database is set.
#   4. builds      — a real Vite production build per target, and a real Metro+Hermes
#                    compile. Neither of the above can see a missing module, a bad
#                    dynamic require, or syntax Hermes rejects — the failures that
#                    produce an app which installs and then white-screens.
#
# Gate 1 is first because it is the cheapest and because it is the one that has actually
# taken production down. `expo-contacts` was added to the mobile package.json and the
# regenerated lockfile was left out of the commit as "unrelated". Every gate below
# passed — the dependency was installed locally, so types, tests and bundles were all
# green — and four consecutive deploys then failed on
# `ERR_PNPM_OUTDATED_LOCKFILE`, because the image build uses `--frozen-lockfile` and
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
# Exactly what the image build runs, so drift fails here instead of on main.
#
# `--lockfile-only` resolves and writes nothing else, so this is a second or two. It is
# deliberately NOT `pnpm install`: installing would happily FIX the drift on this
# machine and stay silent, which is how the problem stayed invisible locally while the
# deploy kept failing.
step "Lockfile matches every package.json"
if ! pnpm install --frozen-lockfile --lockfile-only >/dev/null 2>&1; then
  printf '\033[1;31m  pnpm-lock.yaml is out of date with a package.json.\033[0m\n' >&2
  printf '  Run: pnpm install --lockfile-only   then COMMIT pnpm-lock.yaml.\n' >&2
  printf '  The image build uses --frozen-lockfile and will refuse this.\n\n' >&2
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
#
# `--workspace-concurrency=1`, and it is not a performance knob — it is what makes this gate
# trustworthy.
#
# `pnpm -r run test` defaults to running workspace packages in PARALLEL, so api-server's 438 files
# competed with mobile's 149 and web's 64. api-server's suite is the only one that opens real
# PostgreSQL connections and binds real HTTP servers, and under that contention it failed
# intermittently and differently every run: one file, then three, then four, then none, with skips
# swinging between 3 and 144. The four that failed were always the same kind — the PG-backed ledger
# and idempotency suites and the webhook HTTP harness — and always with `timed out` or
# `ECONNREFUSED`, never an assertion. Run on its own, the same suite passes 435 of 435.
#
# So nothing was wrong with the code and the gate said otherwise three runs out of four. That is the
# worse failure: this script IS the CI for this repository — GitHub Actions has never executed here,
# as the header explains — and a gate that is red for environmental reasons is one people learn to
# ignore, at which point it protects nothing. The same argument the dependency audit above makes for
# choosing `critical` over `high`.
#
# The cost is wall-clock time, which is the right thing to spend. Reliability of the only gate beats
# a faster answer nobody trusts.
step "Tests (api-server, web, mobile — one package at a time, see note)"
pnpm -r --workspace-concurrency=1 --if-present run test || fail "tests"

# ── 3b. The hard financial invariant, under REAL concurrency ─────────────────
#
# Gate 3 runs on PGlite, which is a single connection and therefore cannot express two
# parallel transactions. "Two simultaneous requests must never spend the same balance" is
# precisely the claim that needs real concurrent connections to mean anything, so the
# checks that prove it are gated behind LEDGER_TEST_DATABASE_URL and are SKIPPED by gate 3.
#
# `.github/workflows/ci.yml` has a `ledger-invariant` job with a postgres:16 service for
# them. That job has never run and cannot run, for the reason at the top of this file — so
# without this step the only proofs of the invariant under concurrency execute nowhere at
# all. That is the exact failure mode the repository has already been bitten by twice: a
# suite gated behind an env var nothing sets (tier2-lifecycle rotted to 9 failures of 12
# unnoticed), and a green pipeline that had never executed.
#
# What runs here:
#   · scripts/ledger-adversarial.cjs      — 44 assertions. 30 parallel full-balance debits
#     on ₦3,000 → exactly 1 wins; 40 parallel ₦200 debits → exactly 15 win, closing ₦0.00;
#     ₦3,000.00 succeeds and ₦3,000.01 is refused; 10 identical webhook redeliveries →
#     exactly 1 credit; a failed ledger insert rolls the debit back entirely.
#   · ledger-journal-concurrency.db.test.ts — 8 cases. The deferred balance constraint under
#     concurrency, concurrent backfills, mid-transaction rollback.
#   · vas-cutover-concurrency.db.test.ts   — 4 cases. ONE opening position when 20 replicas race
#     to capture it. A doubled opening position is uniquely unrecoverable by observation: it
#     debits asset:vas_prepaid and credits equity:opening_balance twice, so the journal stays
#     BALANCED and no provider statement exists to contradict it. Removing the guards makes this
#     pin twenty of them.
#
# It SKIPS LOUDLY rather than passing when no throwaway PostgreSQL is reachable. A gate that
# reports success for work it did not do is worse than no gate: it is the thing that made the
# original problem invisible. Set LEDGER_TEST_DATABASE_URL to a disposable database, or run
# `artifacts/api-server/scripts/run-ledger-adversarial.sh`, which starts its own container.
step "Ledger + float invariants under real concurrency (44 assertions + 17 cases)"
if [ -n "${LEDGER_TEST_DATABASE_URL:-}" ]; then
  ( cd artifacts/api-server && node scripts/ledger-adversarial.cjs ) \
    || fail "ledger adversarial harness: the overspend invariant does NOT hold under concurrency"
  ( cd artifacts/api-server \
      && pnpm exec vitest run src/__tests__/ledger-journal-concurrency.db.test.ts ) \
    || fail "ledger journal concurrency suite"
  ( cd artifacts/api-server \
      && pnpm exec vitest run src/__tests__/vas-cutover-concurrency.db.test.ts ) \
    || fail "VAS float cutover concurrency suite: the opening position is NOT unique under a race"
else
  printf '\033[1;33m  ⚠ SKIPPED — no LEDGER_TEST_DATABASE_URL set.\033[0m\n' >&2
  printf '  The overspend invariant is therefore NOT proven under concurrency by this run,\n' >&2
  printf '  and neither is the uniqueness of the VAS float opening position under a race.\n' >&2
  printf '  Gate 3 covered both on PGlite, which is a single connection and cannot race.\n' >&2
  printf '  To prove it:  LEDGER_TEST_DATABASE_URL=postgres://user@host:5432/throwaway pnpm run verify\n' >&2
  printf '  or:           artifacts/api-server/scripts/run-ledger-adversarial.sh\n\n' >&2
  LEDGER_SKIPPED=1
fi

# The closing summary, in one place.
#
# It was in two: the `--fast` early exit printed its own success line and never consulted the
# ledger skip, so `pnpm run verify --fast` with no throwaway database ended on a clean green
# "typecheck + tests passed" — having warned about the unproven invariant 140 seconds earlier,
# where it had scrolled away. A summary that omits the caveat is the same defect as a gate that
# skips silently, just moved to the last line.
summarise() {
  local elapsed=$(( $(date +%s) - START ))
  local caveats=0

  if [ "$FAST" -eq 1 ]; then
    printf '\n\033[1;33m⚠ --fast: skipped the production builds and the mobile bundle.\033[0m\n'
    printf '  Those are the only gates that catch a missing module or syntax Hermes rejects.\n'
    printf '  Run without --fast before pushing.\n'
    caveats=1
  fi

  if [ "${LEDGER_SKIPPED:-0}" -eq 1 ]; then
    printf '\n\033[1;33m⚠ The ledger concurrency proof was SKIPPED.\033[0m\n'
    printf '  This run does NOT establish that two simultaneous requests cannot spend the same balance.\n'
    caveats=1
  fi

  if [ "$caveats" -eq 1 ]; then
    printf '\n\033[1;33m✓ The gates that ran passed in %ds — with the caveats above.\033[0m\n' "$elapsed"
  else
    printf '\n\033[1;32m✓ All gates passed in %ds\033[0m\n' "$elapsed"
  fi
}

if [ "$FAST" -eq 1 ]; then
  summarise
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

summarise

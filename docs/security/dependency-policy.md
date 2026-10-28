# Dependency vulnerability policy (SCA)

## The gate

`.github/workflows/ci.yml` runs two audit steps immediately after install:

| Step | Command | Blocking |
|---|---|---|
| Production critical | `pnpm audit --prod --audit-level critical` | **Yes** — fails the pipeline |
| Full report | `pnpm audit` | No — prints everything, dev included |

`scripts/verify.sh` runs the same blocking check, so the local gate and CI agree.

## Why the gate is scoped this way

Two decisions, both deliberate.

**`--prod` excludes devDependencies.** A vulnerability in a build tool is real, but it is
not in the artifact that serves customer money. Measured when this policy was written:

```
pnpm audit               → 58 advisories (1 low, 15 moderate, 31 high, 11 critical)
pnpm audit --prod        → 41 advisories (13 moderate, 28 high, 0 critical)
```

Every one of the 11 criticals was dev-only tooling. A gate that fails because of the CLI
used to compile the mobile app is a gate people learn to bypass, and a bypassed gate
protects nothing.

**`critical` blocks, `high` reports.** There are 28 high advisories in the production tree
today, essentially all transitive through `expo → @expo/cli`. This repository cannot fix
them — they need an upstream Expo SDK release. A gate set to `high` would be red on the day
it was added, which trains everyone to ignore red. A gate set to `critical` passes today and
genuinely stops the next critical from shipping.

The intent is to ratchet: once the Expo chain is clean, move the blocking level to `high`.

## Severity handling

| Severity | Action | Window |
|---|---|---|
| **Critical** (prod) | Pipeline fails. Do not merge or deploy. | Immediate |
| **High** (prod) | Tracked; upgrade when an upstream fix exists. Escalate if reachable from an authenticated route or the money path. | 30 days |
| **Moderate** (prod) | Reviewed at the next dependency sweep. | 90 days |
| **Low / dev-only** | Recorded in the non-blocking report. | Best effort |

Severity is a starting point, not the decision. A "moderate" in a package that parses
webhook bodies outranks a "critical" in something that only runs on a developer's laptop.
Judge by **reachability from untrusted input**, then by severity.

## Exceptions

An exception is allowed only when all four hold:

1. There is no fixed upstream version, **or** upgrading breaks a verified financial control.
2. The vulnerable code path is not reachable from untrusted input (state *why*).
3. A compensating control exists (state *which*).
4. It has an owner and a review date.

Record it in this file below, with the advisory ID. An exception with no expiry is not an
exception, it is a decision to stop looking.

### Current exceptions

| Advisory | Package | Severity | Reason | Review by |
|---|---|---|---|---|
| GHSA-3jxr-9vmj-r5cp | `brace-expansion` (via `@expo/cli`) | high | Build-time only; not in the API bundle or the mobile JS bundle. No upstream Expo release yet. | Next Expo SDK upgrade |
| GHSA-6gmq-8vp8-gcm6 | `@xmldom/xmldom` (via `@expo/plist`) | high | Reached only by `expo prebuild` on a build machine, never at runtime. | Next Expo SDK upgrade |
| GHSA-g7r4-m6w7-qqqr | `esbuild` | low | Dev-server file read, Windows only. This project builds on Linux and does not expose the esbuild dev server. | Next esbuild bump |

## False positives

`pnpm audit` reports by package version, not by reachability, so a package can be flagged
for a code path this project never calls. Do not silence these — record them as an
exception with the reachability argument written down, so the next person can re-check the
claim instead of re-deriving it.

## Supply-chain controls already in place

These are separate from the audit gate and worth not losing:

- **`minimumReleaseAge: 1440`** (`pnpm-workspace.yaml`) — a new release must be 24 hours old
  before it can be installed. This is the defence against a compromised-maintainer publish,
  which an audit cannot catch because no advisory exists yet.
- **`onlyBuiltDependencies`** — an allowlist of packages permitted to run install scripts,
  so an arbitrary postinstall cannot execute.
- **`--frozen-lockfile`** everywhere (CI and the image build) — the resolved tree is the
  reviewed tree.
- **`overrides`** pinning a single copy of shared/native-adjacent packages.

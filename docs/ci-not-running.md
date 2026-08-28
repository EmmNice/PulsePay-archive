# GitHub Actions has never run on this repository

**Diagnosed 2026-08-28.** Not a workflow bug. The block is above the repository, and
only the account owner can clear it.

## The evidence

Every run — 70 of them — belongs to a workflow that does not exist:

```
$ gh api repos/EmmNice/PulsePay/actions/runs --jq '[.workflow_runs[].workflow_id] | group_by(.) | map({wf:.[0], runs:length})'
[{"runs":70,"wf":344390929}]

$ gh api repos/EmmNice/PulsePay/actions/workflows/344390929
{ "id":344390929, "name":"", "path":"BuildFailed", "state":"deleted" }
```

`path: "BuildFailed"` is not a path. It is GitHub's placeholder for a run it could not
create from a workflow file.

The two real workflows are registered, active, correctly named — and have **never
run**:

```
$ gh api repos/EmmNice/PulsePay/actions/workflows --jq '.workflows[] | {id,name,path,state}'
{"id":344399842,"name":"CI","path":".github/workflows/ci.yml","state":"active"}
{"id":344399843,"name":"Mobile build (EAS)","path":".github/workflows/mobile-build.yml","state":"active"}

$ gh api repos/EmmNice/PulsePay/actions/workflows/344399842/runs --jq .total_count
0
```

## What it is not

Each of these was checked and ruled out:

| Suspect | Finding |
| --- | --- |
| Invalid YAML | Both files parse cleanly. `ci.yml` → `name: "CI"`, `on: push[main] + pull_request`. |
| Encoding / BOM / CRLF | Both plain UTF-8, no BOM. |
| Files missing on GitHub | Present at `main` HEAD via the contents API, correct sizes. |
| Actions disabled | `{"enabled":true,"allowed_actions":"all"}`. |
| Repo archived or disabled | Neither. |
| A fork restriction | Not a fork. |

The `github-actions` check suite reaches `conclusion: startup_failure` with **no jobs
and no logs** (`/logs` → 404). The run never started, so there is nothing for a
workflow change to fix.

## What it almost certainly is

Account-level Actions entitlement. The repository is **private** and owned by a
**user** account, so minutes are metered — private repos draw on the monthly free
allowance, and when that is exhausted, or a payment method is missing or has failed,
GitHub creates the run and fails it at startup with exactly this signature: no jobs,
no logs, `startup_failure`.

This cannot be confirmed from the sandbox — the billing endpoint requires a scope the
available token does not have:

```
$ gh api /users/EmmNice/settings/billing/actions
HTTP 403
```

## How to fix it

Check, in order:

1. **<https://github.com/settings/billing>** — is there a payment method, has it
   failed, and are Actions minutes exhausted?
2. **<https://github.com/settings/billing/spending_limit>** — an Actions spending
   limit of £0 with the free allowance used up produces exactly this.
3. After changing either, push any commit. If the fix worked, the new run will carry
   `path: ".github/workflows/ci.yml"` and a real name instead of `BuildFailed`.

Confirm with:

```
gh api "repos/EmmNice/PulsePay/actions/runs?per_page=1" --jq '.workflow_runs[0] | {name, path, conclusion}'
```

### The option to weigh carefully

Making the repository **public** would make Actions minutes free. It would also
publish the full implementation of a payment system: the fraud rules and their
thresholds, the dual-control and KYC logic, the rate-limit configuration, and every
security control's exact shape. None of that is a secret in the cryptographic sense,
and all of it is a map for anyone probing the live service. Recommendation: **do not**
trade the audit surface of a fintech codebase for CI minutes. Fix the billing.

## Until then

`pnpm run verify` runs the same gates locally, in the same order, and is what has been
used to check every change so far:

```
pnpm run verify          # typecheck + tests + both web builds + api bundle + Hermes
pnpm run verify --fast   # typecheck + tests only
```

State this honestly in reviews: it is one machine and one person's discipline, not an
independent check. Nothing prevents a push that was never verified.

## When Actions does start running

`ci.yml` is deliberately arranged cheapest-gate-first so a failure costs the fewest
minutes. The mobile Hermes compile is the most expensive step and is the last one, and
it is restricted to pushes on `main` plus pull requests that actually touch mobile —
a private repo's free allowance does not survive a full Metro build on every push to
every branch.

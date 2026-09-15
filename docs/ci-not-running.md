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

## What it is — CONFIRMED

**A $0 Actions budget with "stop usage" enabled.**

Settings → Billing and licensing → Budgets and alerts shows five account budgets, one
per product, each reading:

```
Product: Actions   Stop usage: Yes   $0 spent / $0 budget   100%
```

A budget of $0 with *stop usage when the budget is reached* means the limit is already
met before anything runs, so GitHub halts every workflow at startup. That produces
precisely the signature above: a run is created, no job is ever scheduled, no log is
written, and the conclusion is `startup_failure`.

The billing API could not confirm this from the sandbox — it needs a scope the
available token does not have (`gh api /users/EmmNice/settings/billing/actions` → 403)
— so it was found by inspecting the settings page directly.

## How to fix it

1. Go to **Settings → Billing and licensing → Budgets and alerts**.
2. On the **Actions** row, open the `…` menu and either **delete** the budget or
   **edit** it to a non-zero amount. Alternatively turn **Stop usage** off, which
   leaves the budget as an alert rather than a brake.
3. Push any commit. If it worked, the run will carry a real name and
   `path: ".github/workflows/ci.yml"` instead of `BuildFailed`.

```
gh api "repos/EmmNice/PulsePay/actions/runs?per_page=1" --jq '.workflow_runs[0] | {name, path, conclusion}'
```

### On how much to allow

A Free personal account includes 2,000 Actions minutes per month; Pro includes 3,000.
Beyond that, Linux minutes on a private repository are billed per minute.

This workflow is arranged to stay inside the included allowance:

- **Doc-only changes do not trigger it at all** (`paths-ignore` on `**/*.md` and
  `.agents/**`). `docs/**` as a whole is deliberately NOT ignored, because
  `psb-upgrade-contract.test.ts` reads `docs/9psb-waas.postman.json` as a test input.
- **The Metro + Hermes compile**, by far the most expensive step, runs on `main` and
  only on pull requests that touch `artifacts/pulsepay-mobile/`, `lib/`,
  `package.json` or the lockfile.
- **Gates are ordered cheapest first**, so a failure costs the fewest minutes.

A small budget with alerts on is a better setting than no budget: it keeps a runaway
loop from becoming a bill. What does not work is $0 with stop-usage, which is not a
cap but an off switch.

### The option to weigh carefully

Making the repository **public** would make Actions minutes free. It would also
publish the full implementation of a payment system: the fraud rules and their
thresholds, the dual-control and KYC logic, the rate-limit configuration, and every
security control's exact shape. None of that is a secret in the cryptographic sense,
and all of it is a map for anyone probing the live service. Recommendation: **do not**
trade the audit surface of a fintech codebase for CI minutes. Fix the billing.

## Re-verified 2026-09-15

The diagnosis above still holds, and two things were added to it.

**The workflows are valid, including the job added since.** `actionlint 1.7.7` reports zero
findings on all three files — `ci.yml`, `mobile-build.yml`, `ota-update.yml`. This matters
because "the YAML is fine" was previously established by reading it; it is now established by
a linter that knows the schema, the expression syntax and the action inputs. So when the
billing block clears, these files will run. Nothing is waiting on a fix in the repository.

**The failure is pre-execution, and that is now measured rather than inferred.** The run count
has gone from 70 to **1,893**, and the pattern is uniform across every one of them:

```
$ gh api "repos/EmmNice/PulsePay/actions/runs?per_page=100" \
    --jq '[.workflow_runs[].path] | group_by(.) | map({path:.[0], n:length})'
[{"n":100,"path":"BuildFailed"}]
```

Sampled across the whole history — pages 1, 5, 10, 15 and 19, spanning 2026-08-28 to
2026-09-15, on both `push` and `pull_request` — every run is `name:""`, `path:"BuildFailed"`,
`conclusion:"startup_failure"`. Requesting logs for any of them returns **404**: no job was
ever scheduled, so there is no output to fetch. A workflow defect would fail *some* runs, on
*some* events, and would produce a log. This fails all of them, on all events, silently.

## The gap that mattered more than the diagnosis

`ci.yml` grew a `ledger-invariant` job with a `postgres:16` service. It is the only place the
overspend invariant is proven under **real concurrency** — PGlite is a single connection and
cannot express two parallel transactions, so the suites in gate 3 prove the non-concurrent half
only.

That job cannot run, for the reason above. And it had no counterpart in `scripts/verify.sh` —
which this document correctly calls the only gate that actually executes. So the 44-assertion
adversarial harness and the 8 concurrency cases were running **nowhere at all**: skipped by
`pnpm -r run test` because they are gated behind `LEDGER_TEST_DATABASE_URL`, and skipped by CI
because CI does not start.

This is the repository's own recurring failure, for the third time: a suite gated behind an
environment variable nothing sets. `tier2-lifecycle` rotted to nine failures out of twelve
unnoticed for exactly this reason, and its own CI job comment says so.

`verify.sh` now has that gate, as step 5. It **skips loudly** when no throwaway database is
reachable — a warning at the step, and a caveat in the closing summary that changes the verdict
line from "All gates passed" to "The gates that ran passed, with the caveats above". A gate that
reports success for work it did not do is worse than no gate, because it is the thing that made
the original problem invisible.

## Until then

`pnpm run verify` runs the same gates locally, in the same order, and is what has been
used to check every change so far:

```
pnpm run verify          # 9 gates: lockfile, typecheck, audit, tests, ledger concurrency,
                         #          both web builds, api bundle, Hermes
pnpm run verify --fast   # the first five only

# Step 5 needs a throwaway PostgreSQL. Either point it at one:
LEDGER_TEST_DATABASE_URL=postgres://user@host:5432/throwaway pnpm run verify
# or let the harness start its own container:
artifacts/api-server/scripts/run-ledger-adversarial.sh
```

Full run measured on 2026-09-15: **9 gates, all passing, 190s**, including 9,911 api-server
tests, 1,369 web tests, 44/44 adversarial assertions and 8/8 journal concurrency cases against
a real PostgreSQL 15.18, both Vite production builds, and a 7.3M Hermes bundle.

State this honestly in reviews: it is one machine and one person's discipline, not an
independent check. Nothing prevents a push that was never verified.

## When Actions does start running

`ci.yml` is deliberately arranged cheapest-gate-first so a failure costs the fewest
minutes. The mobile Hermes compile is the most expensive step and is the last one, and
it is restricted to pushes on `main` plus pull requests that actually touch mobile —
a private repo's free allowance does not survive a full Metro build on every push to
every branch.

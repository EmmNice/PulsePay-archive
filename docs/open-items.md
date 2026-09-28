# Open items

Three things that are known, deliberately left, and not fixed by any commit in the repository. None
of them is a bug in running code; each is a gap between what the code claims and what is actually
being proven or persisted. Separate from `go-live-checklist.md`, which lists controls switched off for
testing — these are not switches anyone can flip back.

## 1. GitHub Actions is unfunded, so there is no CI

`.github/workflows/ci.yml` is correct and complete. It has never run.

The account's Actions budget is $0, so every queued run ends in `startup_failure` before a step
executes — roughly 2,238 of them. The workflow file is not the problem and editing it will not help:
a job that never starts cannot fail a test, and the green-looking absence of red is what made the
original gaps invisible.

This is the single most load-bearing item on this page. Everything the repository knows how to prove
about itself — including the ledger concurrency job in item 2 — is currently proven only when someone
runs `pnpm run verify` by hand on a laptop, and only for the gates that laptop can satisfy.

**To close:** add a payment method / spending limit to the GitHub account that owns the repository,
then re-run the most recent workflow. Owner-only; no code change is involved. Confirm with
`gh run list --limit 5` showing a status other than `startup_failure`.

## 2. `LEDGER_TEST_DATABASE_URL` is unset, so double-spend is unproven under concurrency

Gate 5 of `scripts/verify.sh` — 44 assertions in `scripts/ledger-adversarial.cjs` plus
`ledger-journal-concurrency.db.test.ts` and `vas-cutover-concurrency.db.test.ts` — **skips loudly** on
every local run. It does not pass. It reports that it did nothing.

The claim those suites exist to test is "two simultaneous requests must never spend the same balance",
and it needs genuinely concurrent connections to mean anything. Gate 3 covers the same paths on
PGlite, which is a single connection and cannot race, so a green gate 3 is not evidence here. The
overspend invariant and the uniqueness of the VAS float opening position are therefore **currently
unproven**.

The harness refuses to run against anything matching a managed host (`rds.amazonaws.com`, `railway`,
`supabase`, `neon.tech`) because it DROPs and recreates tables. Point it at a throwaway only.

**To close**, either:

```sh
artifacts/api-server/scripts/run-ledger-adversarial.sh          # starts its own container
LEDGER_TEST_DATABASE_URL=postgres://user@host:5432/throwaway pnpm run verify
```

CI already provisions a `postgres:16` service and sets the variable for the `ledger-invariant` job, so
**item 1 closes this one as a side effect**. Until then it has to be run by hand, and the result
should be recorded somewhere, because a skip leaves no trace.

## 3. `escalatedTransfers` lives in memory, so restarts re-alert stuck transfers

`artifacts/api-server/src/routes/routes.ts` — `const escalatedTransfers = new Set<number>()`, used by
`notifyAdminsOfStuckTransfer`.

The Set exists to make the alert fire once per stuck transfer rather than every five minutes. It is
process-local: a deploy or a crash empties it, and the next `pending-transfer-reconcile` pass
re-escalates every transfer that is still pending — a fresh `transfer_stuck_pending` security event,
at `severity: "high"`, for a transfer an admin may already be working.

Two consequences, in the order they matter:

- **Alert noise on the money-out path.** The same incident arrives repeatedly. Noise on a high
  severity channel is how a real one gets skimmed past.
- **No record of what was escalated.** Because the state is only in RAM, nothing can answer "was this
  transfer already raised, and when?" outside the current process lifetime. The audit trail has the
  events but the dedupe decision is invisible.

Note what is *not* wrong: no customer is affected, no money moves differently, and the reconciler
itself is durable — it persists `last_success_at` and survives restarts. Only the "have I already
shouted about this one" memory is volatile.

**To close:** persist the escalation instead of remembering it — a nullable `escalated_at` on the
transfer row, or a uniqueness constraint on the security event, and let the database be the dedupe.
Deliberately not done now: it is a schema change on the transfer table, and the instruction for this
round was money, compliance, balances and recovery only. This is none of those.

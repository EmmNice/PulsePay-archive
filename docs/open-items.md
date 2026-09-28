# Open items

What is known, deliberately left, and not closed by any commit in the repository. Separate from
`go-live-checklist.md`, which lists controls switched off for testing — these are not switches anyone
can flip back.

## Automated checks do not run on push

`.github/workflows/ci.yml` is correct and complete, and it is not executing. Runs end before any step
starts, so nothing in the workflow file is at fault and editing it will not help — a job that never
starts cannot fail a test, and the absence of red is not green.

The practical consequence: everything this repository knows how to prove about itself is proven only
when someone runs `pnpm run verify` locally. That includes the concurrency gate below, which needs a
real PostgreSQL and is skipped without one.

Until runs execute, treat a local `pnpm run verify` as the gate, and run it before every push.

## Closed since this file was written

Kept here briefly so the history is legible rather than silently rewritten.

**The double-spend invariant is now proven under real concurrency.** It had never been executed —
`LEDGER_TEST_DATABASE_URL` was unset, so `pnpm run verify` gate 5 skipped it on every run. It has now
been run against a throwaway PostgreSQL and passes: 44 assertions in `scripts/ledger-adversarial.cjs`,
13 in `ledger-journal-concurrency.db.test.ts`, 4 in `vas-cutover-concurrency.db.test.ts`. See §2 of
`PULSEPAY_PRD.md` for what those assertions establish and how to reproduce them. The gate still skips
unless a database is configured, and that skip is deliberate: it reports honestly rather than passing.

**Stuck-transfer escalation now survives a restart.** The once-per-transfer dedupe was a process-local
`Set`, so every deploy re-raised a `high` severity alert for every still-pending transfer, and two
replicas could not coordinate at all. It is now `bank_transfers.stuck_escalated_at`, claimed with a
conditional UPDATE and released again if the alert fails to send. See §14.1 of `PULSEPAY_PRD.md`.

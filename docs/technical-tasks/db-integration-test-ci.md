# Technical Task: DB Integration Test & CI Wiring

## Status: TEST IMPLEMENTED — CI workflow still outstanding

## Background
During Phase 3 (PR #32), an internal-transfer double-counting regression test was
written and verified using PGlite over TCP, then deleted before commit per the
smoke-test protocol (that PGlite instance served one connection at a time and was
unsuitable for CI). The task was tracked so the coverage would not be lost.

## What is now done
- `@electric-sql/pglite` added as a devDependency of `artifacts/api-server`.
  It runs real Postgres compiled to WASM **in-process**, so no external service,
  no TCP listener, and no single-connection limitation — which is what made the
  original approach unsuitable for automated runs.
- `"test": "vitest run"` script added to `artifacts/api-server/package.json`.
- Regression test implemented at
  `artifacts/api-server/src/payment/__tests__/internal-transfer-double-count.test.ts`
  (9 assertions, all passing).
- The two pre-existing unit test files were validated as required before wiring
  CI. Four assertions were failing; all four were **stale tests**, not product
  bugs — see "Stale tests corrected" below. Whole suite is now green:
  **3 files, 57 tests passing.**

## What the regression test covers
- The sender sees only its own `transfer_out` leg.
- The recipient sees only its own `transfer_in` leg.
- Neither side's total is inflated (a single ₦5,000 transfer reports ₦5,000, not
  ₦10,000).
- Conservation of money: sent − received == 0.
- Ordinary single-sided rows (e.g. airtime) are still included, guarding against
  "fixing" the double count by over-filtering and dropping real activity.
- An unrelated wallet sees neither leg.
- **Negative control**: the naive `from = w OR to = w` predicate is run over the
  same rows and asserted to double-count. Without this, a test that stopped
  exercising the scope would still pass while protecting nothing.
- **Parity check**: reads `storage.ts` and asserts the real Drizzle predicate
  still matches the SQL transcribed in the test, so the two cannot drift apart
  silently.

## Stale tests corrected while wiring the suite
Each asserted behaviour that had since been deliberately changed. Two of them
would have re-introduced real defects had they simply been made to pass:

1. `PaymentService.verifyTransaction` expected status `"PAID"` (Monnify's
   vocabulary) — 9PSB reports `"SUCCESS"`, which the fixture already used.
   Assertion updated.
2. `createVirtualCard` mock-mode tests assumed mock issuance is inferred from a
   missing API key. It is now gated solely on `ALLOW_MOCK_CARDS`, precisely so a
   misconfigured production deploy cannot quietly hand out fabricated cards.
   Tests now set the opt-in explicitly.
3. "always mocks NGN cards (even with live key)" — **inverted**. That was true and
   was the bug: no NGN virtual card had ever been real while customers were shown
   a PAN and CVV for it. Now asserts NGN is not mocked without the opt-in.
4. "falls back to mock when the issuer.createCard throws" — **inverted**. Silently
   substituting a fabricated card for a failed issuance shows the customer card
   details belonging to no card at any issuer, and every payment declines with no
   explanation. Now asserts the issuer error is surfaced.

## Still outstanding
**CI workflow.** There is no `.github/workflows/` in this repository at all, so
adding one is a new piece of project infrastructure (choosing triggers, Node
version, pnpm cache strategy, and whether it gates merges) rather than a
mechanical edit. The test suite it would run is now in place and green, so this
is the only remaining step:

```yaml
# .github/workflows/test.yml — suggested
on: [pull_request, push]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22, cache: pnpm }
      - run: pnpm install --frozen-lockfile
      - run: pnpm run typecheck
      - run: pnpm --filter @workspace/api-server run test
```

No Postgres service container is needed — PGlite is in-process, so the suite runs
with no external dependencies.

## How to run locally
```bash
pnpm --filter @workspace/api-server run test
```

## ⚠️ Why `@electric-sql/pglite` is a devDependency of BOTH api-server and lib/db

Do not remove it from either one. `drizzle-orm` declares `@electric-sql/pglite`
as an **optional peer dependency**, and pnpm creates a separate `drizzle-orm`
instance per distinct resolved peer set. Installing pglite into only one package
therefore gives that package a different `drizzle-orm` instance from the other:

```
drizzle-orm@0.45.2_@types+pg@8.20.0_pg@8.22.0                          <- lib/db
drizzle-orm@0.45.2_@electric-sql+pglite@0.5.4_@types+pg@8.20.0_pg@8.22.0 <- api-server
```

Drizzle's column and table types are nominal (`Column.config` is `protected`), so
the schema objects exported by `@workspace/db` stop being assignable to the query
builders in api-server, and `pnpm run typecheck` fails with hundreds of errors of
the form:

```
Property 'config' is protected but type 'Column<...>' is not a class derived from 'Column<...>'
```

Declaring pglite in both packages keeps the peer set identical, so a single
`drizzle-orm` instance is shared and the types line up. Installing it at the
workspace root instead does **not** work, because peer resolution is per-package.

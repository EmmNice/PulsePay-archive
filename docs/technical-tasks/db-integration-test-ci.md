# Technical Task: DB Integration Test & CI Wiring

## Status: TRACKED (not yet implemented)

## Background
During Phase 3 (PR #32), an internal-transfer double-counting regression test was written and verified using PGlite over TCP. The test included 9 assertions covering the storage layer's handling of internal transfers to prevent balance double-counting.

The test was executed successfully during development but had to be deleted before commit per the established smoke-test protocol (PGlite in /projects/sandbox/pgtest serves ONE connection at a time and is not suitable for CI).

## What exists today
- `vitest` is installed as a devDependency in `artifacts/api-server/package.json`
- Two unit tests exist under `artifacts/api-server/src/payment/__tests__/`
- No `test` script is wired in `api-server/package.json`
- No CI workflow runs tests

## What is needed
1. **Add a `test` script** to `artifacts/api-server/package.json` that runs vitest
2. **Add a `test:integration` script** that runs integration tests requiring a live Postgres
3. **Wire CI** (GitHub Actions) to run unit tests on every PR and optionally integration tests with a Postgres service container
4. **Re-implement the regression test** at `artifacts/api-server/src/payment/__tests__/internal-transfer-double-count.test.ts` using vitest + PGlite (or a Postgres testcontainer pattern)

## Test specification (from Phase 3 verification)
The test should verify:
- Creating a user with initial wallet balance
- Creating an internal transfer transaction
- Verifying the wallet balance is updated correctly (debited once, not double-counted)
- Verifying the recipient balance is updated correctly (credited once)
- Verifying transaction records are created with correct amounts
- Verifying the net position across both wallets equals zero (conservation of money)

## Why this cannot be done automatically right now
- The current PGlite setup in the sandbox is a single-connection TCP instance not suitable for CI
- Adding a GitHub Actions workflow with a Postgres service container requires careful testing that the vitest integration test pattern works in that environment
- The existing two unit tests under `src/payment/__tests__/` would need to be validated as still passing before wiring CI

## Recommended implementation path
1. Add `"test": "vitest run"` and `"test:integration": "vitest run --config vitest.integration.config.ts"` to api-server/package.json
2. Create `vitest.integration.config.ts` that expects `DATABASE_URL` env var
3. Write the double-counting regression test using @electric-sql/pglite or a real Postgres connection
4. Add `.github/workflows/test.yml` with a Postgres service container for integration tests
5. Validate all existing unit tests still pass

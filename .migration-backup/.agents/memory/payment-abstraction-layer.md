---
name: Payment Abstraction Layer
description: Architecture decisions, gotchas, and invariants for the server/payment/ adapter layer
---

## Structure

- `server/payment/` — all new code; barrel export via `index.ts`
- Three adapters: MonnifyAdapter (banking), PaystackAdapter (card/NIN), AllaweeAdapter (virtual cards)
- PaymentService is a frozen plain object (not a class) — routes all ~25 ops to the right adapter
- PaymentProviderFactory caches one adapter instance per provider; tests use `.override()` / `.reset()`

## Critical Invariants

**PaymentConfig must use lazy getters (not static values)**
- All `paymentConfig.*` properties must be ES getters that read `process.env` at call time
- Static values (e.g. `secretKey: process.env.PAYSTACK_SECRET_KEY`) are evaluated at module load and break test isolation when env vars change in `beforeEach`/`afterEach`
- **Why:** Tests override env vars; production may also need late binding (Railway injects vars before requests, not always before module load)

**AbortError import in PaymentService**
- `import pRetry, { AbortError } from "p-retry"` — `pRetry.AbortError` does NOT exist in p-retry v7+
- Throw `new AbortError(error)` for non-retryable errors; pRetry unwraps via `err.originalError`

**MapIterator in Factory**
- `Array.from(this.registry.keys())` not `[...this.registry.keys()]` — tsconfig `lib` doesn't include downlevel iteration

## Routing Map (canonical)

| Operation | Provider |
|---|---|
| Virtual Accounts, BVN, Banks, Disbursements, Tx verify | Monnify |
| Card payment init/verify, NIN verify | Paystack |
| Virtual cards, Customers, Merchant tokens | Allawee |

## Idempotency Requirements (SEVERE if violated)

- `/api/paystack/callback` — must use `db.transaction` + `noteTag = card_ref:${ref}` unique check before crediting wallet
- `/api/wallet/fund-card/verify` — same idempotency pattern already in place; additionally must check `verified.metadata.userId === userId` before crediting (ownership binding)
- Both use `SELECT ... FOR UPDATE` on wallets row to prevent race conditions

## Test Strategy

- MockPaymentProvider implements IPaymentProvider; supports `.setResponse()`, `.setError()`, `.calls()`
- PaymentService tests use factory overrides, not real adapters
- Adapter tests mock the underlying provider module (e.g. `vi.mock("../../monnify.js")`)
- Health check tests must set all required env vars in `beforeEach` for `enabled` getter to return true
- `vitest.config.ts` at project root; test script: `npm test`

## Files Added/Changed

New: `server/payment/` (entire directory), `PAYMENT_README.md`, `vitest.config.ts`
Updated: `server/kyc.ts` (verifyNinWithPaystack → PaymentService), `server/card_provider_adapter.ts` (delegates to AllaweeAdapter), `server/paystack.ts` (re-export shim), `server/routes.ts` (Paystack routes → PaymentService, idempotency + ownership fixes)

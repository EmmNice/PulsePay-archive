# PulsePay Payment Abstraction Layer

**Architecture:** Provider-Agnostic Adapter Pattern  
**Location:** `server/payment/`

---

## Overview

All payment operations are routed through a single `PaymentService` that dispatches to the correct provider adapter based on the operation type. No route handler or business logic file should import from a provider SDK directly.

```
Business Logic (routes.ts, kyc.ts)
          │
          ▼
   PaymentService          ← Single point of entry. Handles logging, retries, timeouts.
          │
          ├─────────────────┬──────────────────┐
          ▼                 ▼                  ▼
  MonnifyAdapter    PaystackAdapter    AllaweeAdapter
          │                 │                  │
   Monnify API       Paystack API        Allawee API
```

### Routing Map

| Operation | Provider |
|---|---|
| Virtual Accounts, Bank Transfers, BVN Verify | **Monnify** |
| Card Payments (ATM/Debit funding), NIN Verify | **Paystack** |
| Virtual Cards, Customers, Merchant Tokens | **Allawee** |

---

## Directory Structure

```
server/payment/
├── types/
│   ├── IPaymentProvider.ts   — Universal interface all adapters implement
│   ├── dtos.ts               — Shared Data Transfer Objects (DTOs)
│   └── errors.ts             — Standardized error hierarchy
├── config/
│   └── PaymentConfig.ts      — Centralized env var access (no hardcoded creds)
├── adapters/
│   ├── MonnifyAdapter.ts     — Monnify implementation
│   ├── PaystackAdapter.ts    — Paystack implementation
│   └── AllaweeAdapter.ts     — Allawee implementation (with mock fallback)
├── PaymentProviderFactory.ts — Registry & singleton cache for adapters
├── PaymentService.ts         — Central router with retry/logging/timeout
├── index.ts                  — Public barrel export
└── __tests__/
    ├── setup.ts
    ├── fixtures.ts
    ├── mocks/
    │   └── MockPaymentProvider.ts
    ├── PaymentService.test.ts
    ├── MonnifyAdapter.test.ts
    ├── PaystackAdapter.test.ts
    └── AllaweeAdapter.test.ts
```

---

## Using PaymentService

```typescript
import { PaymentService } from "./payment/index.js";

// ── Virtual account creation (→ Monnify)
const account = await PaymentService.createVirtualAccount({
  accountReference: "PP-USER-abc123",
  accountName: "PP / Jane Doe",
  customerEmail: "jane@example.com",
  customerName: "Jane Doe",
});

// ── BVN verification (→ Monnify)
const bvn = await PaymentService.verifyBvn({
  bvn: "12345678901",
  name: "Jane Doe",
  dateOfBirth: "1990-01-15",
  mobileNo: "08031234567",
});

// ── NIN verification (→ Paystack)
const nin = await PaymentService.verifyNin("12345678901");

// ── Card payment initialization (→ Paystack)
const init = await PaymentService.initializeCardPayment({
  email: "jane@example.com",
  amountNgn: 5000,
  reference: "PP-CARD-001",
  callbackUrl: "https://pulsepay.ng/api/paystack/callback",
});

// ── Virtual card creation (→ Allawee)
const card = await PaymentService.createVirtualCard({
  userId: "user-001",
  currency: "USD",
  nameOnCard: "JANE DOE",
});

// ── Health check all providers
const health = await PaymentService.checkAllProviders();
```

---

## Error Handling

All adapters throw from the standardized error hierarchy — never raw Error objects.

```typescript
import {
  PaymentError,
  AuthenticationError,
  ValidationError,
  ProviderUnavailableError,
  TimeoutError,
  DuplicateTransactionError,
  InsufficientFundsError,
  UnsupportedOperationError,
} from "./payment/index.js";

try {
  await PaymentService.disburseFunds({ ... });
} catch (err) {
  if (err instanceof DuplicateTransactionError) {
    // Safe to return 409 — do not retry
  } else if (err instanceof InsufficientFundsError) {
    // Return 400 with user-friendly message
  } else if (err instanceof ProviderUnavailableError) {
    // PaymentService already retried — return 503
  }
}
```

### Retry Policy (built into PaymentService)

| Error Class | Retryable | Max Attempts |
|---|---|---|
| `ProviderUnavailableError` | ✅ Yes | 3 |
| `TimeoutError` | ✅ Yes | 3 |
| `AuthenticationError` | ❌ No | 1 |
| `ValidationError` | ❌ No | 1 |
| `DuplicateTransactionError` | ❌ No | 1 |
| `InsufficientFundsError` | ❌ No | 1 |
| `UnsupportedOperationError` | ❌ No | 1 |

Backoff schedule: 1 s → 2 s → 4 s (exponential, `factor: 2`).

---

## Environment Variables

All provider credentials are centralized in `server/payment/config/PaymentConfig.ts`.
**Never hardcode credentials in adapter or route files.**

```env
# Monnify
MONNIFY_API_KEY=
MONNIFY_SECRET_KEY=
MONNIFY_CONTRACT_CODE=
MONNIFY_BASE_URL=https://api.monnify.com          # omit for sandbox

# Paystack
PAYSTACK_SECRET_KEY=
PAYSTACK_PUBLIC_KEY=

# Allawee
ALLAWEE_API_KEY=live_...                           # must start with live_ for real cards

# Tuning (optional)
PAYMENT_REQUEST_TIMEOUT_MS=30000
PAYMENT_MAX_RETRIES=3
ALLOW_TEST_MODE=false                              # true only in dev/staging
```

---

## Running Tests

```bash
npx vitest run                    # run all payment tests once
npx vitest                        # watch mode
npx vitest run --reporter=verbose # verbose output
```

---

## 🚀 Adding a New Gateway (e.g. Flutterwave) — Under 1 Hour

### Step 1 — Implement `IPaymentProvider` (~30 min)

```typescript
// server/payment/adapters/FlutterwaveAdapter.ts
import type { IPaymentProvider, ProviderName } from "../types/IPaymentProvider.js";
import { UnsupportedOperationError, classifyProviderError } from "../types/errors.js";
// ... import your DTOs

export class FlutterwaveAdapter implements IPaymentProvider {
  readonly providerName: ProviderName = "flutterwave"; // add to ProviderName union first

  async initializeCardPayment(params) {
    // Call Flutterwave's /payments endpoint
    // Map to CardPaymentInitDTO
  }

  async verifyCardPayment(reference) {
    // Call Flutterwave's /transactions/:id/verify
    // Map to CardPaymentVerifyDTO
  }

  // Throw UnsupportedOperationError for everything else:
  async createVirtualAccount() { throw new UnsupportedOperationError("flutterwave", "createVirtualAccount"); }
  // ... etc for all remaining methods
}
```

### Step 2 — Add `"flutterwave"` to the `ProviderName` union (~1 min)

```typescript
// server/payment/types/IPaymentProvider.ts
export type ProviderName = "monnify" | "paystack" | "allawee" | "flutterwave" | "mock";
```

### Step 3 — Register in the Factory (~2 min)

```typescript
// server/payment/PaymentProviderFactory.ts — inside the constructor:
import { FlutterwaveAdapter } from "./adapters/FlutterwaveAdapter.js";
this.register("flutterwave", FlutterwaveAdapter);
```

### Step 4 — Add routing in PaymentService (~2 min)

```typescript
// server/payment/PaymentService.ts
initializeCardPayment(params) {
  // Switch to Flutterwave:
  return callWithRetry("flutterwave", "initializeCardPayment", () =>
    PaymentProviderFactory.getProvider("flutterwave").initializeCardPayment(params),
  );
},
```

### Step 5 — Add env vars to PaymentConfig (~2 min)

```typescript
// server/payment/config/PaymentConfig.ts
flutterwave: {
  secretKey: optional("FLW_SECRET_KEY"),
  publicKey: optional("FLW_PUBLIC_KEY"),
  get enabled() { return !!this.secretKey; },
},
```

### Step 6 — Write tests (~15 min)

Copy `PaystackAdapter.test.ts` as a template. Mock `fetch`, test success paths, error classification, and unsupported operations.

**That's it.** No endpoint changes. No route modifications. No existing test breakage.

---

## Mock Provider (for Tests)

```typescript
import { MockPaymentProvider } from "./payment/__tests__/mocks/MockPaymentProvider.js";
import { PaymentProviderFactory } from "./payment/index.js";

// Override a provider in your test:
const mock = new MockPaymentProvider("monnify");
mock.setResponse("createVirtualAccount", { accountReference: "PP-001", ... });
PaymentProviderFactory.override("monnify", mock);

// After test:
PaymentProviderFactory.reset();
```

---

## Checklist for Production Readiness

- [ ] All 6 env vars set in Railway (see Variables tab)
- [ ] `MONNIFY_BASE_URL=https://api.monnify.com` (production, not sandbox)
- [ ] `ALLAWEE_API_KEY` starts with `live_` (not test/sandbox key)
- [ ] `ALLOW_TEST_MODE=false`
- [ ] `KYC_ENCRYPTION_KEY` set (64-char hex)
- [ ] Run `npx vitest run` — all tests pass
- [ ] `GET /api/admin/system-health` returns all providers healthy

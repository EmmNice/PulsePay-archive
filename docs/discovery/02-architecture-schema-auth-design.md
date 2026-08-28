# PulsePay Collect — Architecture, Schema & Authorization Design
## Steps 3, 4, 5 (+ webhook, transaction, onboarding, integration design)

**Status:** Design only. **No implementation code written.**
**Depends on:** `01-payment-collection-discovery.md` (Steps 1–2)
**Next gate:** Step 6 (Build sandbox configuration) — awaiting approval of this document.

> ## ⚠️ PARKED — read this first
>
> Written 2026-08-13, merged 2026-08-28 to stop the work being lost. **No code from it
> exists.** This describes a *possible second product* — merchant payment collection and
> a public banking API — which is a different thing from the consumer app that ships
> today.
>
> The six architecture decisions it needed were answered and are listed below, so the
> design is not blocked on us. What it is blocked on:
>
> 1. **Approval of this document** (the Step 6 gate).
> 2. **Flutterwave v4 test credentials.**
> 3. **A provider answer, and this is the real blocker:** §0.1 found that v4 has **no
>    documented subaccount or split-payment support**. Every such page lives under the
>    v3 documentation. Decision 2 chose subaccount/split settlement *"where supported"*,
>    so whether that mechanism exists on v4 at all is unresolved — and it is the pivot
>    the schema turns on. Ask Flutterwave before building anything on it.
>
> Nothing here needs attention while the consumer app is the priority. It is on `main` so
> it is findable when it does.

**Architecture decisions received and applied:**
1. New product on Flutterwave **v4**; consumer app stays on v3, untouched.
2. Collect-on-behalf-of via Flutterwave **subaccount/split settlement where supported**. PulsePay does **not** operate an internal customer-money settlement ledger as the primary mechanism.
3. Settlement via **Flutterwave v4** infrastructure. 9PSB only as an explicit, decided fallback.
4. Separate `businesses` + `business_users`. No merchant flags on consumer `users`.
5. Platform admin separate from merchant admin.
6. Separate Postgres **schema**, strict tenant isolation.
7. **Nothing Flutterwave-specific gets hard-coded unless the current v4 documentation confirms it.** Unconfirmed capabilities sit behind an adapter.

---

## 0. Two provider findings that shape this design

### 0.1 🔴 v4 subaccounts / split payments are NOT documented

Every subaccount and split-payment page lives under `/v3.0/` or `/v2.0/` documentation paths:
[Split Payments (v3)](https://developer.flutterwave.com/v3.0/docs/split-payments),
[Create a collection subaccount (v3)](https://developer.flutterwave.com/v3.0/reference/create-a-sub-account),
[Payout Subaccount (v3)](https://developer.flutterwave.com/v3.0/docs/payout-subaccount).

The **v4** flows — [General Flow](https://developer.flutterwave.com/docs/main-payment-flow) and
[Orchestrator Flow](https://developer.flutterwave.com/docs/payment-orchestrator-flow) — document
`customers` → `payment-methods` → `charges` and contain **no subaccount or split parameter**. The v4
[Settlements](https://developer.flutterwave.com/docs/settlements) page describes settlement to
*"your linked bank account"* or *"your F4B wallet"* — singular, the account holder's own.

**Therefore decisions #1 and #2 cannot both be confirmed from current official documentation.**
Per §36 and decision #7, I will not fabricate a v4 subaccount endpoint, and I will not silently fall
back to an internal ledger you explicitly rejected.

**Resolution — the `MerchantAccountStrategy` seam (§7 below):** the v4 charge/verify/settlement-read
paths are fully documented and get built now. *How a business is represented at the provider* is
isolated behind one interface with three candidate implementations, selected by configuration once
Flutterwave answers. No schema change is required to switch between them.

### 0.2 🔴 Settlement is not testable in sandbox

The v4 Settlements page states plainly: **only live/production transactions are eligible for
settlement**, and the account must be approved for settlement.

So in sandbox we can build and verify the settlement *read* path, the reconciliation model and the
dashboard, but **no real settlement data will exist**. Prompt §28 requires this be labelled rather
than invented, and §32 forbids fake settlement data. The dashboard will show an explicit
"not available in sandbox" state, never a fabricated figure.

### 0.3 v4 facts this design is built on (all from official docs)

| | |
|---|---|
| Auth | OAuth 2.0 `client_credentials` → `https://idp.flutterwave.com/realms/flutterwave/protocol/openid-connect/token` |
| Token life | `expires_in: 600` (10 min); refresh ≥60s early |
| Sandbox host | `https://developersandbox-api.flutterwave.com` |
| Production host | `https://f4bexperience.flutterwave.com` |
| Required headers | `X-Trace-Id`, `X-Idempotency-Key` (12–255 chars) |
| Test scenarios | native scenario-key header (1–1000 chars) |
| Charge status | `pending`, `succeeded`, plus `issuer_response {type, code}` |
| `next_action` | `requires_pin`, `requires_otp`, `redirect_url`, `requires_additional_fields`, `payment_instruction` |
| Card data | **only card fields encrypted** (`nonce` + `encrypted_*`) — no PAN reaches PulsePay |
| Settlement fees | `stamp_duty`, `charge_fee` |
| Test data retention | archived after 30 days |
| Method approvals | "Some payment methods require additional approval" |

---

## 1. Step 3 — Target architecture

```
  business.pulsepay.com.ng            api.pulsepay.com.ng/v1
  (merchant dashboard — React)        (public developer API)
            │                                    │
            │ session cookie                     │ Bearer secret key
            └──────────────┬─────────────────────┘
                           ▼
        ┌──────────────────────────────────────────────────┐
        │        @workspace/collect-api   (NEW service)     │
        │                                                   │
        │  ┌─────────────────────────────────────────────┐  │
        │  │ Edge:  env guard → auth → tenant scope →    │  │
        │  │        rate limit → idempotency → validate  │  │
        │  └─────────────────────────────────────────────┘  │
        │  ┌───────────────┬───────────────┬─────────────┐  │
        │  │ Onboarding    │ Collection    │ Settlement  │  │
        │  │ + KYB         │ core          │ read/recon  │  │
        │  ├───────────────┼───────────────┼─────────────┤  │
        │  │ Webhook engine (inbound + outbound)         │  │
        │  ├─────────────────────────────────────────────┤  │
        │  │ Audit · API log · Compliance events         │  │
        │  └─────────────────────────────────────────────┘  │
        └───────────────┬───────────────────┬──────────────┘
                        ▼                   ▼
            CollectionProvider        BankingProvider
              (interface)               (interface)
                    │                        │
              FlutterwaveV4              9PSB (existing)
              + MerchantAccountStrategy   ← fallback only if decided
```

**Package boundaries**

| Package | Contents |
|---|---|
| `@workspace/collect-api` | **NEW.** The service above. |
| `@workspace/collect-web` | **NEW.** Merchant dashboard SPA. |
| `@workspace/money` | **EXTRACTED** from `api-server/src/money.ts`. Exact-kobo arithmetic, already tested. Shared, not duplicated. |
| `@workspace/webhook-core` | **EXTRACTED** from the proven `handleInboundWebhook` shape: authenticate → log → dedupe → ack → confirm → apply. |
| `@workspace/db` | **EXTENDED** with a `collect` schema. Zero changes to consumer tables. |
| `artifacts/api-server` | **UNTOUCHED** except the platform-admin read endpoints in §6.2. |

**Why a separate service.** The consumer `api-server` is ~25k lines with 86 admin routes. Adding a
public developer API to it would couple merchant uptime to consumer deploys and put merchant traffic
behind consumer middleware. Separate service = independent deploys, independent rate limits,
independent blast radius. Satisfies §17 and §33.

**Domain boundary rule.** `collect-api` may **never** read or write consumer tables directly. If a
consumer-side capability is ever needed (e.g. 9PSB fallback payouts), it goes through an
authenticated internal HTTP boundary, not a shared connection to consumer tables.

---

## 2. Step 4 — Database schema

Postgres schema **`collect`**, same instance. No foreign key crosses into the consumer schema.

### 2.1 Conventions

- **Money:** `NUMERIC(20,4)` — wider than the consumer tables' `(10,2)`, which caps a row at
  ₦99,999,999.99. All JS arithmetic through `@workspace/money` (integer kobo).
- **Environment:** every table holding money, credentials or events carries
  `environment collect.environment NOT NULL` (`sandbox` | `production`). Enforced in every query path.
- **Tenancy:** every business-owned table carries `business_id NOT NULL`, and **every unique
  constraint is composite on `business_id`** so one merchant's reference can never collide with
  another's.
- **Immutability:** `payments`, `ledger_entries`, `webhook_events` are append-only. State changes are
  new `payment_attempts` / `payment_state_transitions` rows, never destructive updates (§27).
- **IDs:** external-facing prefixed public ids (`pay_…`, `bus_…`, `whe_…`) distinct from internal PKs.
- **Timestamps:** `created_at`, `updated_at` on all; `deleted_at` for soft-deletable config rows.

### 2.2 Identity & onboarding

```
collect.businesses
  id                bigserial PK
  public_id         text UNIQUE NOT NULL              -- bus_…
  legal_name        text NOT NULL
  trading_name      text
  rc_number         text                              -- CAC RC number
  tin               text
  business_type     collect.business_type NOT NULL     -- limited_company | enterprise | ngo | …
  industry          text
  website           text
  support_email     text NOT NULL
  support_phone     text
  onboarding_state  collect.onboarding_state NOT NULL DEFAULT 'draft'
  live_enabled      boolean NOT NULL DEFAULT false     -- production access; requires 'approved'
  risk_tier         collect.risk_tier NOT NULL DEFAULT 'standard'
  suspended_reason  text
  created_at, updated_at
  UNIQUE (rc_number) WHERE rc_number IS NOT NULL

collect.business_users
  id, business_id FK, user_email citext NOT NULL
  password_hash     text                              -- bcrypt(12), own auth; NOT consumer users
  role              collect.business_role NOT NULL     -- owner|admin|developer|finance|support|viewer
  status            collect.member_status NOT NULL      -- invited|active|disabled
  email_verified_at timestamptz
  mfa_secret_enc    bytea                              -- encrypted at rest
  last_login_at     timestamptz
  UNIQUE (business_id, user_email)

collect.business_invites
  id, business_id FK, email, role, token_hash, expires_at, accepted_at, invited_by
```

**A business must always have ≥1 `owner`.** Enforced by trigger — the last owner cannot be demoted
or removed.

### 2.3 KYB — modelled to your exact requirement list

```
collect.kyb_document_type ENUM
  'cac_certificate_of_incorporation'
  'cac_status_report'                 -- Recent Status Report / Application for Registration
  'memart'                            -- Memorandum & Articles of Association
  'tin_certificate'
  'proof_of_business_address'         -- utility bill, ≤ 3 months old
  'pep_declaration'
  'director_id'                       -- valid means of ID, per director
  'other'

collect.business_documents
  id, business_id FK
  document_type     collect.kyb_document_type NOT NULL
  director_id       bigint FK → business_directors  -- required for 'director_id'
  storage_key       text NOT NULL          -- object storage; never in Postgres
  file_sha256       text NOT NULL          -- tamper evidence + duplicate detection
  mime_type, byte_size
  document_issued_on date                  -- REQUIRED for proof_of_business_address
  review_status     collect.review_status NOT NULL DEFAULT 'pending'   -- pending|approved|rejected
  rejection_reason  text
  reviewed_by, reviewed_at
  uploaded_by FK → business_users
  created_at

collect.business_directors
  id, business_id FK
  first_name, middle_name, last_name NOT NULL
  date_of_birth     date NOT NULL
  bvn_enc           bytea            -- ENCRYPTED AT REST. never returned by any API.
  bvn_last4         text             -- for display only
  bvn_verified_at   timestamptz
  nin_enc           bytea            -- ENCRYPTED AT REST
  nin_last4         text
  nin_verified_at   timestamptz
  is_pep            boolean          -- from the PEP declaration
  pep_details       text
  shareholding_pct  numeric(5,2)
  is_active         boolean NOT NULL DEFAULT true
```

**Validation rules enforced server-side, not in the UI:**

| Requirement | Rule |
|---|---|
| Utility bill ≤ 3 months | `proof_of_business_address` rejected unless `document_issued_on >= today - 90 days` |
| BVN / NIN of **all** active directors | cannot submit for review while any `is_active` director lacks a verified BVN **and** NIN |
| Valid ID for **all** active directors | one approved `director_id` document per active director |
| PEP declaration | ≥1 approved `pep_declaration`; every director must have `is_pep` explicitly set (not null) |
| CAC, Status Report, MEMART, TIN | one approved document of each type |

`can_request_live(business)` is a single server-side function returning the **list of unmet
requirements**, used by both the merchant dashboard checklist and the platform-admin review screen —
so the two can never disagree.

BVN/NIN are encrypted with the same key-management approach as the existing consumer
`KYC_ENCRYPTION_KEY`, and are **never** returned by any API — only `*_last4` and a verified flag.

### 2.4 Onboarding state machine

```
draft ──submit──► pending_verification ──email/phone ok──► under_review
                                                              │
                          ┌───────────────────────────────────┼──────────────┐
                          ▼                                   ▼              ▼
                      approved                            rejected      more_info_required
                          │                                   │              │
                    live_enabled=true                    (back to draft) ────┘
                          │
                      suspended ◄──── platform admin, any state
```

**Sandbox access requires no approval** — available from `draft` (§13, sandbox-first).
**Production requires `approved` + `live_enabled`,** which only a platform admin can set.

### 2.5 Credentials

```
collect.api_keys
  id, business_id FK
  public_id       text UNIQUE NOT NULL     -- key_…  (safe to display/log)
  environment     collect.environment NOT NULL
  key_type        collect.key_type NOT NULL     -- secret | public
  secret_hash     text NOT NULL                 -- SHA-256(pepper || secret). NEVER the secret.
  last4           text NOT NULL                 -- display only
  scopes          text[] NOT NULL
  label           text
  created_by FK, created_at
  last_used_at    timestamptz
  expires_at      timestamptz                   -- optional rotation window
  revoked_at      timestamptz
  revoked_by
  INDEX (secret_hash) WHERE revoked_at IS NULL
```

The secret is generated, shown **once**, and never recoverable. Lookup is by hash, so a database
compromise does not yield usable keys. Rotation creates a new key and leaves the old one valid until
its `expires_at`, so integrations can roll over without downtime.

### 2.6 Collection core

```
collect.customers
  id, business_id FK, public_id, environment
  email citext, name, phone, meta jsonb
  provider_customer_id text                -- FLW cus_…
  UNIQUE (business_id, environment, email)

collect.payments                            -- the intent. immutable except status/derived fields.
  id, business_id FK, public_id, environment
  reference        text NOT NULL            -- merchant's reference
  amount           numeric(20,4) NOT NULL
  currency         char(3) NOT NULL
  status           collect.payment_status NOT NULL DEFAULT 'initialized'
  customer_id      FK NULL
  payment_method_type collect.payment_method_type    -- card | bank_transfer | ussd | mobile_money | …
  description, meta jsonb
  redirect_url     text
  expires_at       timestamptz
  amount_settled   numeric(20,4)            -- from provider, never computed by us
  fee_amount       numeric(20,4)
  provider_charge_id text                   -- FLW chg_…
  idempotency_key  text
  created_via      collect.created_via      -- api | payment_link | dashboard
  UNIQUE (business_id, environment, reference)      -- merchant reference uniqueness
  UNIQUE (provider_charge_id) WHERE provider_charge_id IS NOT NULL

collect.payment_attempts                    -- one row per provider interaction. append-only.
  id, payment_id FK, attempt_no
  provider, provider_charge_id
  request_trace_id  text                    -- our X-Trace-Id, for provider support tickets
  idempotency_key   text
  next_action_type  text                    -- redirect_url | requires_otp | payment_instruction | …
  provider_status   text                    -- raw
  issuer_code, issuer_type                  -- from issuer_response
  error_code, error_message
  raw_response      jsonb                   -- masked
  created_at

collect.payment_state_transitions            -- audit of every status change
  id, payment_id FK, from_status, to_status, reason, source, created_at
      -- source: webhook | verify | api | reconciliation | admin

collect.refunds
  id, business_id FK, payment_id FK, public_id, environment
  amount numeric(20,4), currency, status collect.refund_status
  provider_refund_id, reason, requested_by, created_at
  UNIQUE (business_id, environment, reference)

collect.payment_links
  id, business_id FK, public_id (slug), environment
  title, description, amount NULL           -- NULL = customer enters amount
  currency, is_active, max_uses, use_count
  expires_at, created_by
```

### 2.7 Settlement (mirror, not source of truth)

```
collect.settlements                          -- MIRRORED from the provider. we never compute these.
  id, business_id FK, environment
  provider_settlement_id text NOT NULL       -- FLW stm_…
  gross_amount, net_amount numeric(20,4)
  currency char(3)
  status text                                -- provider's value, normalised separately
  destination text                           -- 'wallet' | 'bank_account'
  due_at, settled_at timestamptz
  charge_count int
  fees jsonb                                 -- [{type: stamp_duty|charge_fee, amount}]
  raw jsonb
  synced_at timestamptz NOT NULL
  UNIQUE (provider_settlement_id, environment)

collect.settlement_payments                  -- link table, when the provider discloses membership
  settlement_id FK, payment_id FK, amount, PRIMARY KEY (settlement_id, payment_id)
```

**No `ledger_entries` table as a settlement mechanism** — decision #2. A double-entry ledger is
deliberately *not* the primary settlement path. Settlement rows are a **read-model mirror** of
Flutterwave's settlement API, used for merchant visibility and reconciliation only. This keeps
customer money out of PulsePay's control, which is both your instruction and the lighter regulatory
posture.

### 2.8 Webhooks, idempotency, logs

```
collect.webhook_endpoints
  id, business_id FK, environment, url NOT NULL
  signing_secret_enc bytea NOT NULL          -- encrypted; revealed once on creation
  enabled_events text[] NOT NULL
  is_active boolean, description
  consecutive_failures int NOT NULL DEFAULT 0
  disabled_at timestamptz, disabled_reason text

collect.webhook_events                       -- canonical event. append-only.
  id, business_id FK, environment, public_id  -- evt_…
  event_type text NOT NULL                    -- payment.succeeded | payment.failed | refund.succeeded …
  payload jsonb NOT NULL                      -- exactly what merchants receive
  payment_id FK NULL
  created_at

collect.webhook_deliveries
  id, webhook_event_id FK, webhook_endpoint_id FK
  attempt_no int NOT NULL
  status collect.delivery_status NOT NULL     -- pending|succeeded|failed|exhausted
  response_status int, response_body_excerpt text  -- truncated
  error text, duration_ms int
  next_retry_at timestamptz
  delivered_at timestamptz
  UNIQUE (webhook_event_id, webhook_endpoint_id, attempt_no)

collect.provider_webhook_events               -- INBOUND dedupe (provider → us)
  id, provider text, provider_event_id text, environment
  payload jsonb, processed_at, status
  UNIQUE (provider, provider_event_id)        -- ← the duplicate guard (§8)

collect.idempotency_keys
  id, business_id FK, environment
  key text NOT NULL
  request_fingerprint text NOT NULL           -- SHA-256 of method+path+body
  response_status int, response_body jsonb     -- replayed verbatim
  locked_at timestamptz, completed_at timestamptz
  expires_at timestamptz NOT NULL              -- 24h
  UNIQUE (business_id, environment, key)

collect.api_logs
  id, business_id FK NULL, api_key_id FK NULL, environment
  request_id, method, path, status int, latency_ms int
  ip inet, user_agent
  request_excerpt jsonb, response_excerpt jsonb   -- MASKED (§22)
  payment_reference text, created_at

collect.audit_logs
  id, business_id FK NULL, actor_type, actor_id, action, target_type, target_id
  before jsonb, after jsonb, ip, created_at

collect.compliance_events
  id, business_id FK, event_type, severity, details jsonb, resolved_at, resolved_by
```

### 2.9 Provider linkage — the seam for the unconfirmed capability

```
collect.provider_accounts
  id, business_id FK, environment
  provider text NOT NULL                      -- 'flutterwave'
  strategy collect.merchant_account_strategy NOT NULL
       -- 'subaccount_split' | 'dedicated_credentials' | 'platform_of_record'
  provider_account_ref text                   -- subaccount id / client id / NULL
  split_type text                             -- 'percentage' | 'flat'  (if applicable)
  split_value numeric(20,4)
  settlement_bank_code, settlement_account_last4
  status collect.provider_account_status       -- pending|active|failed|unsupported
  capability_snapshot jsonb NOT NULL           -- what the provider confirmed at link time
  linked_at, raw jsonb
  UNIQUE (business_id, environment, provider)
```

This one table is what makes decision #7 real: whichever way Flutterwave answers, the *schema does
not change* — only the `strategy` value and the adapter implementation behind it.

---

## 3. Step 5 — Authentication & authorization

### 3.1 Two distinct authentication surfaces

| Surface | Who | Mechanism |
|---|---|---|
| Merchant dashboard | `business_users` | session cookie, bcrypt(12), email verification, TOTP MFA (mandatory for `owner`/`finance`) |
| Public developer API | server-to-server | `Authorization: Bearer <secret key>` over HTTPS |
| Platform admin | PulsePay staff | existing staff identity, **read-mostly**, separate authorization (§6.2) |

`business_users` is a **separate identity store** from consumer `users` (decision #4). A person may
hold both accounts; they are unrelated records.

### 3.2 API key verification path

1. Reject non-HTTPS.
2. Parse `Bearer`; reject malformed without a DB hit (cheap rejection of scanners).
3. `SHA-256(pepper || secret)` → indexed lookup `WHERE revoked_at IS NULL`.
4. **Timing-safe** comparison.
5. Reject if `expires_at` passed.
6. **Environment gate:** a `sandbox` key on a production deployment (or vice versa) is rejected
   before any handler runs, and the mismatch is logged as a compliance event.
7. Bind `business_id` + `scopes` + `environment` to the request context.
8. Rate limit per key.
9. `last_used_at` updated asynchronously — never on the request's critical path.

Keys are never logged, never in error messages, never returned after creation.

### 3.3 Scopes

```
payments:read     payments:write     refunds:read      refunds:write
customers:read    customers:write    settlements:read  payment_links:read
payment_links:write                  webhooks:read     webhooks:write
balances:read
```

A secret key holds a subset. Public/test keys are read-only and safe for client-side use. Scope
checks are declared per route and enforced by middleware — never inside a handler where it could be
forgotten.

### 3.4 RBAC — dashboard

| | Owner | Admin | Developer | Finance | Support | Viewer |
|---|---|---|---|---|---|---|
| View payments | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Initiate refund | ✓ | ✓ | | ✓ | | |
| View settlements | ✓ | ✓ | | ✓ | | |
| Manage API keys | ✓ | ✓ | ✓ | | | |
| Manage webhooks | ✓ | ✓ | ✓ | | | |
| Manage payment links | ✓ | ✓ | | ✓ | | |
| Invite / manage team | ✓ | ✓ | | | | |
| Submit KYB | ✓ | ✓ | | | | |
| View API logs | ✓ | ✓ | ✓ | | ✓ | |
| Change bank details | ✓ | | | | | |
| Delete business | ✓ | | | | | |

Permissions are enforced **server-side** (§11). The UI hides what a role cannot do, but the server is
the authority. Cross-role escalation is covered by the security tests in §5.

### 3.5 Tenant isolation — defence in depth

1. **Request context** carries `business_id`; the data layer takes it as a required argument. There
   is no repository method that can query a business-owned table without it.
2. **Composite uniqueness** on `(business_id, …)` everywhere, so references cannot collide or leak
   existence across tenants.
3. **Postgres Row-Level Security** on every `collect` table, keyed to a per-request
   `SET LOCAL app.business_id`. Recommended: this makes a missing `WHERE` clause return zero rows
   instead of another tenant's data — application bugs stop being breaches.
4. **Opaque public ids** (`pay_…`), non-sequential, so ids are not guessable.
5. **404, not 403,** for another tenant's resource — a 403 confirms existence.
6. **Automated cross-tenant tests** that create two businesses and assert every read path returns
   404 for the other's ids (§30).

### 3.6 Idempotency

Required on every money-creating endpoint. `X-Idempotency-Key` from the merchant.

- Same key + **same** request fingerprint → the stored response is replayed. No second charge.
- Same key + **different** fingerprint → `409`. This is the important case: it prevents a client bug
  from reusing a key for a different payment and receiving the wrong result.
- Concurrent requests with the same key → the second blocks on the row lock, then replays.
- 24-hour retention.
- Separately, the provider call passes its own `X-Idempotency-Key`, so protection exists at both
  layers (§25).

---

## 4. Payment lifecycle

### 4.1 States

`initialized → pending → processing → succeeded | failed | cancelled | expired`
then `succeeded → partially_refunded | refunded | reversed`

Only these transitions are legal; every change writes a `payment_state_transitions` row with its
source. **`succeeded` is terminal-positive and can only be reached from a provider-verified signal —
never from a customer returning to a redirect URL** (§24).

### 4.2 Mapping from Flutterwave v4

| v4 signal | PulsePay status |
|---|---|
| charge created, `next_action` present | `pending` |
| `status: "pending"`, no action outstanding | `processing` |
| `status: "succeeded"` **and** verified amount+currency+reference match | `succeeded` |
| `issuer_response.type` indicating decline | `failed` |
| `expires_at` passed, never verified | `expired` |

The amount comparison is **exact integer kobo** via `@workspace/money`, matching the pattern already
proven in the consumer webhook pipeline. A mismatch never credits — it raises a compliance event.

### 4.3 Verification order (zero-trust)

```
provider webhook ──► authenticate signature
                     └─► dedupe on provider_event_id (unique constraint)
                         └─► ACK 200 fast
                             └─► async: call provider verify endpoint
                                 └─► compare amount + currency + reference (exact kobo)
                                     └─► transition status ONCE, under row lock
                                         └─► emit merchant webhook event
```

Plus a **reconciliation sweep** for payments left non-terminal past a threshold: re-verify against
the provider, and surface any provider/PulsePay disagreement as a compliance event rather than
silently overwriting (§27).

---

## 5. Webhook engine

**Inbound (Flutterwave → PulsePay):** signature verification, dedupe via
`UNIQUE (provider, provider_event_id)`, ack-fast-then-verify. Reuses the extracted
`@workspace/webhook-core`.

> The v4 webhook signature scheme is an **open item** — the v4 docs page did not yield the header
> name and algorithm. The v3 mechanism is a `verif-hash` header compared to a shared secret. The
> adapter's `authenticate()` is therefore a per-provider function, and v4's exact scheme will be
> filled in once confirmed. It will **not** be guessed.

**Outbound (PulsePay → merchant):** entirely new.

- Signature: `HMAC-SHA256(endpoint_signing_secret, timestamp + "." + raw_body)`, sent with the
  timestamp so merchants can reject replays. Documented so merchants can verify it.
- Retries: exponential backoff, ~8 attempts over ~24h, full jitter.
- Success = `2xx`. `410 Gone` disables the endpoint immediately.
- After N consecutive failures the endpoint is auto-disabled and the merchant notified — a dead
  endpoint must not consume the queue forever.
- Every attempt recorded in `webhook_deliveries`; merchants can inspect payloads and **manually
  replay** from the dashboard (§13).
- Delivery is decoupled from the request path: a slow merchant endpoint can never slow a payment.

---

## 6. Admin surfaces (decision #5)

### 6.1 Merchant dashboard — `business.pulsepay.com.ng`

Overview · Payments · Customers · Payment Links · Settlements · API Keys · Webhooks · API Logs ·
Sandbox Test Center · Team · Business Profile & KYB · Settings.

Scoped to one business, always. Persistent **SANDBOX MODE** banner driven by the server-reported
environment. Real empty states — no fabricated analytics (§19).

### 6.2 Platform admin — PulsePay staff

Businesses (list, review KYB, approve/reject/suspend) · Collections across all merchants ·
Settlements · Disputes · Webhook health · Integration status · Risk & compliance events ·
System health.

**Deliberately read-mostly.** Staff can approve onboarding, suspend a business, and inspect — they
cannot alter a payment's status or amount. Every action writes an audit row.

Given `Admin.tsx` is already 5,094 lines in one component, these ship as separate components under
`components/admin/collect/*`, following the existing `ComplianceTabs.tsx` precedent.

---

## 7. Integration design — how decision #7 is honoured

```ts
type Capability =
  | "charge.card" | "charge.bank_transfer" | "charge.ussd" | "charge.mobile_money"
  | "refund" | "settlement.read" | "merchant.subaccount" | "split.percentage"
  | "split.flat" | "payout.transfer" | "payment_link";

interface CollectionProvider {
  readonly name: string;
  /** Declared, never assumed. Unconfirmed capabilities are absent. */
  capabilities(): ReadonlySet<Capability>;

  createCharge(req: CreateChargeRequest): Promise<ChargeResult>;
  verifyCharge(ref: ProviderChargeRef): Promise<VerifiedCharge>;
  authenticateWebhook(ctx: InboundContext): boolean;
  parseWebhook(ctx: InboundContext): NormalizedProviderEvent;

  refund?(req: RefundRequest): Promise<RefundResult>;
  listSettlements?(q: SettlementQuery): Promise<SettlementPage>;
}

/** The seam for the unconfirmed subaccount question. */
interface MerchantAccountStrategy {
  readonly kind: "subaccount_split" | "dedicated_credentials" | "platform_of_record";
  provision(business: Business, env: Environment): Promise<ProviderAccountLink>;
  applyToCharge(charge: CreateChargeRequest, link: ProviderAccountLink): CreateChargeRequest;
}
```

**Call sites ask before they act:** `if (!provider.capabilities().has("refund")) → 501 Not
Implemented`, with a message naming the provider requirement. No silent failure, no pretending.

Three candidate strategies, chosen by configuration:

| Strategy | When it applies | Status |
|---|---|---|
| `subaccount_split` | Flutterwave confirms v4 subaccounts + split | **your preferred model — pending confirmation** |
| `dedicated_credentials` | Each business supplies its own FLW client id/secret; PulsePay orchestrates | viable today with zero unconfirmed API surface |
| `platform_of_record` | PulsePay is merchant of record | **heaviest regulatory posture — not selected** |

Everything not dependent on that answer — OAuth token management, charge creation, verification,
webhook processing, settlement reads, idempotency, the dashboard, KYB — is fully specified by current
documentation and can be built now.

---

## 8. Security summary (§23)

Per-feature, not bolted on. Highlights beyond the above: strict input validation (zod) at the edge;
parameterised queries only (Drizzle); secure headers and CSRF on the dashboard's cookie surface;
brute-force protection on merchant login; TOTP MFA for `owner`/`finance`; no PAN or CVV ever stored
(v4 encrypts only card fields, so they never reach us); masked API logs; BVN/NIN encrypted at rest
and never returned.

Two lessons carried deliberately from the consumer platform this session:

1. **Security gates fail closed.** A `NODE_ENV` of `"production "` — one trailing space — silently
   disabled CORS, cookie `Secure` and HSTS. `APP_ENV` here is validated against an explicit
   allow-list at boot and the process refuses to start on an unrecognised value.
2. **A cancelled deploy leaves old code serving.** The running commit is reported by the health
   endpoint so "is my fix live?" is answerable.

---

## 9. Open items for Flutterwave

| # | Question | Blocks |
|---|---|---|
| 1 | Does **v4** support collection subaccounts and split payments? If yes, endpoints and the split parameter on `POST /charges`. | Strategy selection (§7) |
| 2 | If not v4 — is mixing v3 subaccounts with v4 charges supported, or is `dedicated_credentials` the intended model? | Strategy selection |
| 3 | v4 **webhook signature** scheme: header name, algorithm, secret source. | Inbound auth |
| 4 | Which payment methods are enabled on this account, and which need approval? | Method scope |
| 5 | Is there a v4 **hosted checkout / payment link** API, or is hosted checkout v3-only? | Checkout design |
| 6 | Settlement is live-only — is any sandbox settlement simulation available? | Sandbox completeness |
| 7 | Sandbox `client_id` / `client_secret`. | Steps 7–9, 16 |

Questions 1–6 are documentation questions answerable by their support team without credentials.
Question 7 is the dashboard action.

---

## 10. What can be built now vs what waits

**Buildable immediately (no credentials, no unconfirmed API):** schema and migrations; merchant auth,
RBAC and tenant isolation with RLS; API key issuance/rotation/revocation; idempotency layer; the
public `/v1` API surface and its validation; onboarding + KYB with all your document rules; outbound
webhook engine; dashboard and platform-admin screens; API documentation generated from the
implementation; the full test suite including cross-tenant and privilege-escalation tests.

**Waits on question 7 (credentials):** live sandbox charge/verify round-trip, inbound webhook
verification against real events, settlement read.

**Waits on questions 1–2:** only `MerchantAccountStrategy.provision()` and `applyToCharge()`.

Per §3, no implementation code has been written. Awaiting approval to begin **Step 6 — sandbox
configuration**, which I can start without provider credentials.

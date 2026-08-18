# PulsePay Payment Collection — Implementation Status

**Living document.** Updated at the end of every phase, per prompt §35.
**Current position:** Phase 3 complete (authentication, RBAC, tenant-scoped data layer).
**Next: Phase 4 — provider abstraction and the Flutterwave adapter.**

**Tests: 380 passing, 7 reported-blocked, 0 failing. Typecheck clean. Workspace typecheck clean.**

Companion documents: `ARCHITECTURE.md` (design), `EXTERNAL-DEPENDENCIES.md` (blockers),
`HANDOFF.md` (how to continue).

---

## Phase ledger

| # | Phase | Status | Notes |
|---|---|---|---|
| 1 | Repository audit + architecture plan | ✅ **Complete** | This document set. Superseded `docs/discovery/` (PR #26) |
| 2 | Database / domain model + migrations | ✅ **Complete** | 37 tables, RLS enforced and proven, money module, 144 tests |
| 3 | Auth, authorization, merchant isolation, RBAC | ✅ **Complete** | Environment isolation moved into RLS; 380 tests |
| 4 | Provider abstraction + Flutterwave adapter | ⬜ Next | Partly blocked: `FLW-CRED`, `FLW-MERCHANT-STRUCTURE` |
| 5 | Payment engine + transaction lifecycle | ⬜ Not started | Testable against a boundary double |
| 6 | API keys + merchant API | ⬜ Not started | Fully buildable now |
| 7 | Checkout / payment experience | ⬜ Not started | UI + state machine buildable; live charge blocked |
| 8 | Webhook ingestion, verification, idempotent processing | ⬜ Not started | Scheme selectable per `FLW-WEBHOOK-SIG` |
| 9 | Fees + internal ledger | ⬜ Not started | Fully buildable now |
| 10 | Settlement / reconciliation | ⬜ Not started | Real data blocked by `FLW-SETTLEMENT-APPROVAL` |
| 11 | Merchant dashboard | ⬜ Not started | Real backend data only; no fake statistics |
| 12 | Developer dashboard + documentation | ⬜ Not started | Docs generated from the implemented API |
| 13 | Currency/capability config; dormant USD/EUR/GBP | ⬜ Not started | NGN on; others present and disabled |
| 14 | Security hardening + audit logging | ⬜ Not started | Built per-feature throughout, audited here |
| 15 | Integration, E2E and failure testing | ⬜ Not started | Blocked items tagged, never faked |
| 16 | Final requirements audit | ⬜ Not started | Full matrix against every prompt requirement |

Legend: ✅ complete · 🟡 in progress · ⬜ not started · 🔴 blocked

---

## Phase 1 checklist (per §35)

| Requirement (§2) | Where established | Status | Verification | Result |
|---|---|---|---|---|
| Identify framework | `ARCHITECTURE.md` §2 | ✅ | read `package.json`, `pnpm-workspace.yaml` | pnpm monorepo, Node ≥20.19, pnpm 10.34.5 |
| Frontend architecture | §2, §3.3 | ✅ | read `pulsepay-web/vite.config.ts` | React 19 + Vite + wouter; `APP_TARGET` entry-point split |
| Backend architecture | §2, §3.1 | ✅ | counted files/lines/routes | Express 5; 165 non-test files, ~59.4k lines, 366 routes |
| Database | §2 | ✅ | read `lib/db` | single Postgres; 43 tables; `schema.ts` 1,407 lines |
| ORM / data access | §2 | ✅ | read `lib/db/package.json` | Drizzle + `drizzle-kit push`; `pg` pool |
| Authentication | §6 | ✅ | read `localAuth.ts`, `docs/deployments.md` | express-session cookies, bcrypt(12) |
| Authorization | §6 | ✅ | read schema + admin modules | five role booleans on `users`; separate admin cookie + `X-Admin-Token` |
| Existing API conventions | §7.1 | ✅ | grepped all route registrations | `/api/<area>/…`; **0 of 366** versioned |
| Config / env management | §13 | ✅ | read `env.ts`, `startup-validation.ts` | central env module + boot validation + readiness |
| Deployment architecture | §13 | ✅ | read `railway.toml`, `vercel.json`, `docs/deployments.md` | Railway (app+API), Vercel (admin static) |
| Existing PulsePay services | §2 | ✅ | listed `artifacts/*`, `lib/*` | api-server, pulsepay-web, pulsepay-mobile, mockup-sandbox |
| Existing payment code | §2.1, §10 | ✅ | read `payment/`, `flutterwave.ts` | `IPaymentProvider` (~30 methods), factory, hardcoded per-op routing |
| Existing integrations | §2.1 | ✅ | read adapters | 9PSB (WaaS/VAS), Allawee (cards), Flutterwave v3 (funding + bills) |
| Existing testing infra | §14 | ✅ | listed `__tests__`, vitest configs | Vitest; ~40 api-server suites; bundle-separation test |
| Existing logging/monitoring | §15 | ✅ | read `securityTelemetry.ts`, `providerDiag.ts` | structured logs, security events, provider diagnostics |
| Existing security mechanisms | §15 | ✅ | read `security.ts`, `admin-isolation.ts` | fail-closed CORS, IP allow-list, rate-limit store, admin isolation |
| Do not replace unnecessarily | §2, §1.1 | ✅ | documented reuse/replace decision per subsystem | reuse table in §2 |
| Document why if replacing | §1.1, §4.4 | ✅ | consumer schema constraints cited with line numbers | recorded |

**Phase 1 gaps found and closed during self-audit**

1. The earlier discovery docs claimed v4 lacks refunds/transfers/balances/account-resolve. Verified
   against official documentation as **incorrect**; corrected in `ARCHITECTURE.md` §18.
2. The earlier docs proposed **no ledger**. Reversed — required by §20 and by the wallet money flow.
3. The earlier docs proposed building on **v4**. Reversed — prompt §7 pins the subaccount structure to v3.
4. Initial reading assumed a single pooled PulsePay wallet. Investigation showed Flutterwave's payout
   subaccount responses report `"bank_name": "Flutterwave MFB"`, i.e. **per-merchant** wallets are a real
   documented product. This materially changes reconciliation and is now an explicit open question
   (`FLW-MERCHANT-STRUCTURE`) with a fork-tolerant schema rather than a guess.
5. Discovered that payout subaccount wallets are **NGN-only**, which constrains §16 multi-currency.
   Recorded as a capability limit rather than a code branch.

---

## Phase 2 checklist (per §35)

| Requirement | Implementation | Status | Test | Result |
|---|---|---|---|---|
| §9 merchants/workspaces | `collect.businesses` | ✅ | `schema-constraints` | live access gated on `approved` by check constraint |
| §9 merchant users | `business_users`, `business_invites` | ✅ | `schema-constraints` | last-owner trigger blocks lockout |
| §9 roles/permissions | `business_role` enum, `role_permissions` | ✅ | `schema-invariants` | 6 roles seeded; owner widest; viewer has no `:write` |
| §9 customers | `customers` | ✅ | drift | per-business, case-insensitive email uniqueness |
| §9 payment requests | `payments` | ✅ | `schema-constraints` | `(business_id, environment, reference)` unique |
| §9 transactions | `transactions` | ✅ | `schema-constraints` | status progresses; gross/fees/net all stored |
| §9 payment attempts | `payment_attempts` | ✅ | `schema-constraints` | append-only enforced by trigger |
| §9 payment references | `payments.reference`, `transactions.pulsepay_reference` | ✅ | `schema-constraints` | two merchants may share a reference |
| §9 currencies | `currency_config` | ✅ | `schema-invariants` | NGN enabled; USD/EUR/GBP present, disabled |
| §9 payment methods | `payment_methods` (table, not enum) | ✅ | `schema-invariants` | 4 seeded; new method needs no migration |
| §9 provider accounts/subaccounts | `provider_accounts` | ✅ | `blocked-by-provider` | all 3 structures representable |
| §9 provider transactions | `provider_transactions` | ✅ | drift | reconciliation spine; `discovered_via` recorded |
| §9 fees | `fee_rules`, `transaction_fees` | ✅ | drift | basis points; `fee_source` distinguishes reported vs calculated |
| §9 refunds | `refunds` | ✅ | drift | per-business reference uniqueness |
| §9 settlements | `settlements` | ✅ | drift | provider status kept verbatim alongside ours |
| §9 settlement items | `settlement_items` | ✅ | drift | populated only when the provider discloses membership |
| §9 ledger entries | `ledger_accounts`, `ledger_transactions`, `ledger_entries` | ✅ | `schema-constraints` | balance enforced at commit; unbalanced, one-sided and mixed-currency all rejected |
| §9 API keys | `api_keys` | ✅ | drift | hash-only, `last4`, rotation window, revocation |
| §9 webhook endpoints | `webhook_endpoints` | ✅ | drift | encrypted signing secret, auto-disable counter |
| §9 webhook events | `webhook_events`, `provider_webhook_events` | ✅ | `schema-constraints` | provider event id is a unique mutex; amount stored |
| §9 webhook delivery attempts | `webhook_deliveries` | ✅ | drift | per-attempt row, retry schedule |
| §9 API request logs | `api_logs` | ✅ | drift | masked excerpts |
| §9 audit logs | `audit_logs` | ✅ | drift | actor, action, target, before/after |
| §9 environment/test-mode | `environment` enum on 30 tables | ✅ | `schema-invariants` | NOT NULL asserted per table |
| §9 configuration/capabilities | `currency_config`, `provider_capabilities`, `platform_config`, `kyb_requirements` | ✅ | `schema-invariants` | capabilities seeded **empty** — none confirmed |
| §9 no floating point for money | `BIGINT` minor units | ✅ | `schema-invariants` | every `*_minor` is bigint; no `real`/`double`/`money` anywhere |
| §9 currency stored with value | `currency` on every table with an amount | ✅ | `schema-invariants` | swept across the whole schema |
| §10 transaction fields | `transactions` | ✅ | drift | all 18 listed fields present |
| §10 lifecycle + reversal/refund/chargeback | `transaction_status` × `settlement_status`, `refunds`, `disputes` | ✅ | `schema-constraints` | `settled` requires `successful` |
| §16 multi-currency, NGN only | `currency_config` | ✅ | `schema-invariants` | activation is configuration |
| §17 capability-driven methods | `provider_capabilities` | ✅ | `blocked-by-provider` | absent capability ⇒ not offered |
| §18 fee model | `fee_rules`, `transaction_fees` | ✅ | drift | provider vs platform fee separable |
| §19 settlement/reconciliation | `settlements`, `settlement_items`, `reconciliation_runs` | ✅ | drift | `amount_delta_minor` makes drift a number |
| §20 ledger immutability + reversal | append-only triggers, `reverses_ledger_transaction_id` | ✅ | `schema-constraints` | update and delete both refused |
| §6 tenant isolation server-side | RLS + composite uniqueness + two roles | ✅ | `tenant-isolation` (17 tests) | unfiltered read, IDOR, cross-tenant update/delete/insert, reassignment all blocked |
| §14 test/live isolation | `environment` column + `COLLECT_APP_ENV` | ✅ | `schema-constraints` | sandbox and production references are separate namespaces |
| §25 opaque non-sequential ids | `db/ids.ts` | ✅ | `ids.test` | prefixed, rejection-sampled, unbiased |
| §29 unit + integration tests | 8 suites | ✅ | — | 144 passing |
| §32 no placeholders | — | ✅ | `blocked-by-provider` | 7 blocked tests named and reported, none faked |

### Gaps found during Phase 2 self-audit, and closed

1. **`schema_migrations` was unprotected.** The RLS guard in migration 0002 caught it on first run —
   the runner creates it in the `collect` schema before 0001. Now the one documented exception:
   privileges revoked from both app roles, RLS enabled but not forced (forcing it would lock out the
   migration connection that owns it).
2. **`provider_accounts.split_flat_minor` had no currency.** Found by the "every amount has a
   currency" invariant test. Added a `currency` column plus a check constraint that a flat split
   amount cannot exist without one. This is also semantically necessary: payout subaccount wallets are
   NGN-only at the provider.
3. **`ledger_transactions` had no `business_id`,** so the group could not be tenant-scoped by RLS —
   only its entries could. Added, nullable, since a settlement group can span merchants.
4. **The blocked-test summary never printed.** Vitest skips a file whose every test is skipped,
   *hooks included*, so the `afterAll` that reported blockers vanished exactly when it was needed.
   Each blocked suite now carries one active test that asserts the registry and prints it.
5. **No public-id generator existed.** Added `db/ids.ts` with per-resource prefixes and rejection
   sampling. A biased id generator is invisible in review, so its distribution is tested.
6. **`vitest.config.ts` used a removed option.** `test.poolOptions` was silently ignored in Vitest 4;
   moved to top-level `maxWorkers`.

### Deliberately deferred from Phase 2

| Item | To phase | Why |
|---|---|---|
| Chart-of-accounts seeding (clearing, settled cash, revenue accounts) | 9 | Account codes should be defined by the posting logic that uses them, not guessed in advance. |
| Legal payment state-transition enforcement | 5 | Belongs with the payment engine that performs the transitions. |
| `can_request_live()` server function | 3 | The `kyb_requirements` catalogue it reads is in place. |
| Drizzle relations / query helpers | 3 | Added per-repository as the data-access layer is built. |

---

## Phase 3 checklist (per §35)

| Requirement | Implementation | Status | Test | Result |
|---|---|---|---|---|
| §6 tenant isolation at the data layer | `db/client.ts` `withTenant` / `withService` | ✅ | `db/client.test.ts` | unfiltered read returns only own rows; forged insert `42501` |
| §6 isolation not reliant on the frontend | RLS policies + two DB roles | ✅ | `tenant-isolation`, `client` | proven through the production client, not only raw SQL |
| §6 authorization server-side | `rbac/permissions.ts` | ✅ | `rbac/permissions.test.ts` | matrix read from the database via the service role |
| §13 API key test/live separation | `environment` on `api_keys` + prefix in the secret | ✅ | `auth/apiKeys.test.ts` | test key on live deployment refused before any query |
| §13 secrets hashed, never plaintext | `SHA-256(pepper ‖ secret)` | ✅ | `apiKeys`, `crypto` | plaintext absent from the row; pepper required ≥16 chars |
| §13 shown once only | `issueApiKey` returns the secret; only the hash persists | ✅ | `apiKeys` | public id proven not to embed the secret |
| §13 secure rotation | `expires_at` overlap window | ✅ | `apiKeys` | key inside window still authenticates |
| §13 revocation is immediate | `revoked_at`, checked per request | ✅ | `apiKeys` | next request refused; no cache to expire |
| §14 environment isolation | **RLS dimension** via `collect.current_environment()` | ✅ | `client`, `tenant-isolation` | sandbox scope cannot read, write or update production rows |
| §14 credentials cannot cross environments | prefix check + stored-environment check + `live_enabled` | ✅ | `apiKeys` | four distinct refusals, all `environment_mismatch` |
| §25 IDOR | opaque ids + RLS | ✅ | `client`, `tenant-isolation` | another merchant's row by primary key returns nothing |
| §25 privilege escalation | role matrix; reassignment refused | ✅ | `rbac`, `tenant-isolation` | `business_id` reassignment `42501`; viewer denied every write |
| §25 API key theft | hash + pepper + timing-safe compare | ✅ | `apiKeys`, `crypto` | wrong pepper yields `unknown` |
| §25 secret exposure | audit redaction, hash-only storage, uniform errors | ✅ | `audit/log.test.ts` | nested secrets redacted; decrypt errors byte-identical |
| §25 replay (second factor) | `mfa_last_step` | ✅ | `auth/totp.test.ts` | used step refused, reported as `replayed` not `no_match` |
| §25 session fixation | token rotated on MFA completion | ✅ | `auth/login.test.ts` | old token dead the instant the new one exists |
| §25 SQL injection | parameterised only; one audited `sql.raw` | ✅ | `security-invariants.test.ts` | source-level guard on `sql.raw` usage |
| §25 information disclosure | `not_found` never `forbidden` for other tenants | ✅ | `security-invariants` | error taxonomy asserted |
| §25 rate abuse (per account) | lockout on `failed_login_count` / `locked_until` | ✅ | `auth/login.test.ts` | locks after 5, lifts after 15 minutes |
| §26 audit logging | `audit/log.ts`, closed action union | ✅ | `audit/log.test.ts` | actor, action, target, context; never throws |
| §27 error taxonomy | `http/errors.ts` | ✅ | `security-invariants` | provider-unknown is 202 and not retryable |
| Password hashing | `bcrypt(base64(sha256(pw)), 12)` | ✅ | `auth/password.test.ts` | distinguishes inputs differing past bcrypt's 72-byte limit |
| Second factor mandatory for owner/finance | `mfaRequiredFor` | ✅ | `auth/login.test.ts` | enrolment required before access |
| MFA implementation correctness | RFC 6238 | ✅ | `auth/totp.test.ts` | all six official Appendix B vectors |
| `can_request_live()` | `onboarding/liveReadiness.ts` | ✅ | `onboarding/liveReadiness.test.ts` | one function, unmet list, shared by dashboard and admin |
| Encryption at rest | AES-256-GCM, context-bound | ✅ | `crypto/secrets.test.ts` | ciphertexts not interchangeable between columns |

### Verification the phase gate required

| Gate | Result |
|---|---|
| A revoked key stops authenticating | ✅ next request refused, reason `revoked` |
| A sandbox key is refused on production, and the reverse | ✅ refused from the prefix, before any query |
| A `viewer` cannot reach any write | ✅ every `:write` permission denied |
| A cross-tenant read is `not_found`, not `forbidden` | ✅ RLS returns zero rows, so the repository genuinely cannot distinguish the two |

### Gaps found during Phase 3 self-audit, and closed

1. **`issueApiKey` built its scopes array with `sql.raw`,** splicing a caller-supplied
   list into a statement. Replaced with the query builder, and a source-level test now
   asserts `sql.raw` appears in exactly one file for exactly one purpose.
2. **The public id was derived from the last 24 characters of the secret.** `public_id`
   is designed to be logged and quoted in support tickets, so this would have published
   three-quarters of every credential. Now generated independently.
3. **A per-director KYB requirement counted as satisfied when a business had no
   directors.** The evaluators iterate over directors, so an empty list produced no
   failures. A business with nothing submitted reported three-ninths compliance.
4. **Environment isolation was only an application-layer filter.** Moved into the RLS
   policy (migration 0004). This broke eight passing tests, which was the point: they
   had been declaring a business but no environment and seeing payments.
5. **The `decryptSecret` error interpolated its context,** making wrong-key and
   wrong-context failures distinguishable. Now byte-identical.
6. **`audit_logs.environment` is nullable,** so a strict equality predicate would have
   hidden environment-agnostic audit rows from the merchant they concern. Migration 0004
   detects nullability from the catalogue and emits `IS NULL OR =` for that case.

### Deliberately deferred from Phase 3

| Item | To phase | Why |
|---|---|---|
| Express middleware wiring these into routes | 6 | There is no HTTP surface yet; the decisions are framework-agnostic functions |
| Per-IP rate limiting | 14 | Per-account lockout does not stop a slow spread across many accounts from one address |
| Breach-corpus password check | 14 | A real corpus belongs behind a service; the current list covers only the values tried first, and says so |
| CSRF on the cookie surface | 6 | Belongs with the HTTP layer that introduces the cookie |
| Email delivery for verification and reset | 6 | `auth_tokens` and the single-live-token constraint are in place |
| MFA enrolment and recovery-code endpoints | 6 | `mfa_recovery_codes` and TOTP verification are in place |

---

## Requirement → phase map

Used in Phase 16 to prove nothing was missed.

| Prompt § | Requirement | Phase |
|---|---|---|
| §3 | Product boundary; separate application | 1, 11, 12 |
| §4 | PulsePay-branded abstraction; no Flutterwave exposure to merchants | 4, 7, 11, 12 |
| §5 | Provider abstraction; no Wema/Providus | 4 |
| §6 | Multi-merchant isolation | 2, 3 |
| §7 | Flutterwave architecture; v3 subaccount structure; version isolated | 4 |
| §8 | Retrieve and normalise provider data | 4, 5, 10 |
| §9 | Database / domain model | 2 |
| §10 | Transaction model and lifecycle | 2, 5 |
| §11 | Payment engine | 5 |
| §12 | Merchant-facing API | 6 |
| §13 | API keys | 6 |
| §14 | Test/live isolation | 3, 6, 13 |
| §15 | Webhook system | 8 |
| §16 | Multi-currency, NGN only enabled | 2, 13 |
| §17 | Capability-driven payment methods | 4, 13 |
| §18 | Fees | 9 |
| §19 | Settlement / reconciliation | 10 |
| §20 | Ledger | 9 |
| §21 | Checkout | 7 |
| §22 | Payment links | 7 |
| §23 | Merchant dashboard | 11 |
| §24 | Developer dashboard + docs | 12 |
| §25 | Security | 3, 14 |
| §26 | Audit logging | 14 |
| §27 | Error handling | 5, 14 |
| §28 | Observability | 14 |
| §29 | Testing | every phase; consolidated 15 |
| §30 | Failure testing | 15 |
| §31 | Documentation | 12, 16 |
| §32 | No placeholders | 16 |
| §33 | Credential handling | 4, 14 |

---

## Tests

Run: `pnpm --filter @workspace/collect-api run test`

| | Count |
|---|---|
| Passing | **380** |
| Blocked (external dependency, reported) | **7** |
| Failing | **0** |

| Suite | Tests | What it establishes |
|---|---|---|
| `money/money.test.ts` | 49 | exact arithmetic, currency safety, allocation invariant, rate rounding |
| `db/ids.test.ts` | 13 | opaque prefixed ids, unbiased distribution, key format |
| `db/migrations/runner.test.ts` | 10 | apply, idempotence, checksum drift, out-of-order refusal, rollback |
| `db/schema/schema-drift.test.ts` | 5 | Drizzle matches the SQL, both directions, plus enum values |
| `db/client.test.ts` | 19 | tenant **and environment** isolation through the production client |
| `crypto/secrets.test.ts` | 30 | AES-256-GCM, context binding, tamper detection, uniform errors |
| `auth/totp.test.ts` | 28 | RFC 6238 official vectors, skew window, replay refusal |
| `auth/password.test.ts` | 24 | bcrypt pre-hash beyond 72 bytes, timing uniformity, policy, lockout |
| `auth/apiKeys.test.ts` | 25 | issuance, verification order, revocation, expiry, environment gating |
| `auth/login.test.ts` | 29 | login, one-email-many-merchants, sessions, MFA, token rotation |
| `rbac/permissions.test.ts` | 27 | role matrix from the database, MFA gate, API-scope narrowing |
| `onboarding/liveReadiness.test.ts` | 19 | unmet KYB requirements, age rule, per-director rules, PEP declaration |
| `audit/log.test.ts` | 19 | audit rows, nested-secret redaction, never throws |
| `__tests__/schema-invariants.test.ts` | 16 | RLS coverage, money representation, environment columns, currency config |
| `__tests__/tenant-isolation.test.ts` | 19 | the cross-tenant security proof, in raw SQL |
| `__tests__/schema-constraints.test.ts` | 33 | constraints and triggers, including ledger balance and append-only |
| `__tests__/security-invariants.test.ts` | 14 | source-level guards: `sql.raw`, migration coverage, error taxonomy |
| `__tests__/blocked-by-provider.test.ts` | 1 + 7 blocked | blocker registry is complete and reported |

**Blocked tests** — written out in full and type-checked, so unblocking one means deleting a wrapper
rather than reconstructing intent later. None fakes a provider response.

| Test | Blocker |
|---|---|
| enables exactly the payment methods Flutterwave confirmed | `FLW-METHODS` |
| provisions a merchant using the confirmed subaccount structure | `FLW-MERCHANT-STRUCTURE` |
| creates a virtual account against the provider sandbox | `FLW-CRED` |
| verifies a collection before crediting anything | `FLW-CRED` |
| authenticates a real inbound webhook delivery | `FLW-WEBHOOK-SIG` |
| submits a payout that actually leaves our network | `FLW-EGRESS-IP` |
| reads a real settlement and reconciles it | `FLW-SETTLEMENT-APPROVAL` |

---

## Tracked future refactors

| Item | Why deferred | Trigger to revisit |
|---|---|---|
| Converge `collect-api/src/money` with `api-server/src/money.ts` into a shared package | Extraction from `api-server` is deferred while mobile PR #191 is active; Collect additionally needs multi-currency minor units and integer basis points, which the NGN/kobo module does not have | after PR #191 merges |
| Share the inbound webhook pipeline as a package | same conflict constraint | after PR #191 merges |

### Files touched outside `artifacts/collect-api`

Exactly one: `pnpm-lock.yaml`, unavoidably, because a package was added. `artifacts/*` is already a
workspace glob, so **`pnpm-workspace.yaml` needed no edit**, and `lib/db`, `artifacts/api-server`,
`artifacts/pulsepay-web` and `artifacts/pulsepay-mobile` are untouched —
`git status --short -- artifacts/api-server artifacts/pulsepay-web artifacts/pulsepay-mobile lib/`
returns nothing.

---

## Deviations from the prompt, and why

| Prompt text | Deviation | Reason |
|---|---|---|
| §2 "do not create duplicate systems" | A Collect-local money module parallels `api-server/src/money.ts` | Multi-currency requirement (§16) + owner instruction not to extract while PR #191 is active. Convergence tracked above. |
| §34 phase order | Security (§25) and testing (§29) are applied continuously, not only in Phases 14–15 | Prompt §23/§25 require security "built per-feature, not bolted on". Phases 14–15 remain as consolidated audit gates. |

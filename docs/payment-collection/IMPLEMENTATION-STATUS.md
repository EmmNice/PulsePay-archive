# PulsePay Payment Collection — Implementation Status

**Living document.** Updated at the end of every phase, per prompt §35.
**Current position:** Phases 1–16 complete (gate PASSED, audit in `REQUIREMENTS-AUDIT.md`), plus the
**Enterprise UI/UX design phase** — a shared design system and all three frontend deployables.
**Next: the platform-admin API, which is the only thing standing between the admin console and real data.**

**Backend tests: 986 passing, 17 reported-blocked, 0 failing.
Frontend tests: 178 passing (collect-ui 95, collect-merchant 41, collect-checkout 29, collect-admin 13).
Typecheck clean across collect-api, collect-merchant, collect-checkout, collect-admin and workspace libs.
All three apps build independently.
Defects found and fixed: 2 in Phase 15, 6 in the UI/UX accessibility pass — both sets recorded below.**

Companion documents: `ARCHITECTURE.md` (design), `EXTERNAL-DEPENDENCIES.md` (blockers),
`HANDOFF.md` (how to continue), `REQUIREMENTS-AUDIT.md` (the Phase 16 audit),
`DESIGN-SYSTEM.md` (the UI/UX phase).

---

## Phase ledger

| # | Phase | Status | Notes |
|---|---|---|---|
| 1 | Repository audit + architecture plan | ✅ **Complete** | This document set. Superseded `docs/discovery/` (PR #26) |
| 2 | Database / domain model + migrations | ✅ **Complete** | 37 tables, RLS enforced and proven, money module, 144 tests |
| 3 | Auth, authorization, merchant isolation, RBAC | ✅ **Complete** | Environment isolation moved into RLS; 380 tests |
| 4 | Provider abstraction + Flutterwave adapter | ✅ **Complete** | v3 adapter behind `CollectionProvider`; new blocker `FLW-VA-SPLIT`; 534 tests |
| 5 | Payment engine + transaction lifecycle | ✅ **Complete** | State machine enforced in the **database**; 674 tests |
| 6 | API keys + merchant API (HTTP layer) | ✅ **Complete** | Framework-free pipeline; `PaymentStore` implemented; 810 tests |
| 7 | Checkout / payment experience | ✅ **Complete** (API) | Public checkout shows fee-inclusive `amountToTransfer`; session auth; links; customers. Frontend apps remain |
| 8 | Webhook ingestion, verification, idempotent processing | ✅ **Complete** | Inbound gates in 5; outbound signed delivery + retry + auto-disable here. Inbound scheme still per `FLW-WEBHOOK-SIG` |
| 9 | Fees + internal ledger | ✅ **Complete** | Double-entry posting in the credit transaction; balance derived, DB-enforced; provider fee never assumed |
| 10 | Settlement / reconciliation | ✅ **Complete** (framework) | Reconciliation classifier + run persistence; settlement recording posts only on disclosed membership. Live pulls blocked by `FLW-CRED` / `FLW-SETTLEMENT-APPROVAL` |
| 11 | Merchant dashboard | ✅ **Complete** | `collect-merchant` app; real Collection API only; balance/payments/transactions/customers/links/discrepancies; 36 tests |
| 12 | Developer dashboard + documentation | ✅ **Complete** | API-key CRUD (secret shown once) + webhook endpoints + API reference, folded into `collect-merchant`; backend `routes/apiKeys.ts` (7 tests) |
| 13 | Currency/capability config; dormant USD/EUR/GBP | ✅ **Complete** | NGN enabled; USD/EUR/GBP represented+disabled; capability resolution reads `provider_capabilities` (empty), sandbox-permissive/production-confirmed; `GET /v1/currencies`; dashboard reads availability |
| 14 | Security hardening + audit logging | ✅ **Complete** | `recordAudit` wired into every privileged action; per-IP auth brute-force limit; HSTS; `api_logs` access log |
| 15 | Integration, E2E and failure testing | ✅ **Complete** | Full flow proven end to end; 23 deliberate failure cases; ledger-consistency sweeps; **2 defects found and fixed**; 17 blocked tests reported, none faked |
| 16 | Final requirements audit | ✅ **Complete** | `REQUIREMENTS-AUDIT.md` — §-by-§ matrix, evidence per requirement, blockers, limitations, gaps, defects |
| — | **Enterprise UI/UX design phase** | ✅ **Complete** | `collect-ui` design system + all three deployables built; 6 accessibility defects found and fixed; admin console design-complete but data-blocked on the platform-admin API |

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

## Phase 4 checklist (per §35)

| Requirement | Implementation | Status | Test | Result |
|---|---|---|---|---|
| §4 provider abstraction; no Flutterwave leaked to core | `providers/CollectionProvider.ts` | ✅ | `security-invariants` | only the registry may import the adapter; wire vocabulary confined |
| §7 platform subaccount structure kept configurable | `providers/flutterwave/strategies/*` | ✅ | `adapter.test.ts` | all three candidates representable; no migration to switch |
| §7 no default merchant structure | `config/flutterwave.ts` `merchantStructure()` | ✅ | `flutterwave.test.ts`, `registry.test.ts` | unset ⇒ refusing provider naming the blocker |
| §14 test/live cannot be confused | `assertKeyMatchesEnvironment` | ✅ | `flutterwave.test.ts` | live key in sandbox refuses to serve; unrecognisable key also refuses |
| §14 credentials only from env vars | `readFlutterwaveConfig` | ✅ | `security-invariants` | no key body anywhere in the tree; settings carry no secret |
| §8 capabilities declared, never inferred | `capabilities()` + `v3/endpoints.ts` | ✅ | `adapter.test.ts` | every endpoint carries a provenance field |
| §8 `provider_capabilities` seeded empty | migration 0001 | ✅ | `schema-invariants` | asserted empty; a row needs an observed provider response |
| §10 payouts behind a service boundary | `providers/flutterwave/egress/transport.ts` | ✅ | `registry.test.ts` | availability checked before calling; default not ready |
| §10 blocked payout is parked, not failed | `payoutAvailability()` + `blocked_infrastructure` | ✅ | `schema-constraints` | named reason, resumable |
| §12 timeouts never reported as failures | `ProviderResult` + request `semantics` | ✅ | `client.test.ts` | money-moving timeout ⇒ `indeterminate` |
| Money parsed exactly or not at all | `v3/normalise.ts` `moneyFromProvider` | ✅ | `normalise.test.ts` | `100.505` ⇒ `null`, never rounded, never zero |

### Gaps found during Phase 4 self-audit, and closed

| Gap | Consequence had it shipped | Fix |
|---|---|---|
| Webhook classifier matched `bank_transfer_transaction` as a substring, missing `BankTransfer_transaction` — the spelling v3 uses in its `event.type` field | A real bank transfer classified `ignored` and **never credited**, with nothing logged as an error. Silent non-credit | `classifyEventName` strips separators before matching |
| `collectionSubaccountSplitStrategy` had no documented way to attach a split to a virtual account | An undocumented `subaccounts` parameter would most likely be ignored: every inflow into PulsePay's balance while our records showed merchants as settled — an unfunded liability invisible until a merchant asked for money | Strategy **refuses**; recorded as `FLW-VA-SPLIT` |
| Credential scanner matched `/FLWSECK[-_]/`, firing on the config module's own error message | A guard that fires on documentation gets relaxed by whoever hits it next, and then guards nothing | Pattern requires a 16+ character key **body**; a second test proves it still catches real key shapes |
| Blocker ids existed in code with no entry in `EXTERNAL-DEPENDENCIES.md` | An operator seeing `FLW-VA-SPLIT` in test output has nowhere to go, so the test is parked rather than deferred | `BLOCKER_IDS` is a runtime array; a test asserts every id appears in the register |

---

## Phase 5 checklist (per §35)

| Requirement | Implementation | Status | Test | Result |
|---|---|---|---|---|
| §9 `succeeded` only from a provider-verified signal | `stateMachine.ts` + migration 0005 | ✅ | `stateMachine`, `dbRules` | admin/merchant/clock/`provider_accepted` all refused, in both layers |
| §9 explicit state machine, illegal transitions impossible | rule table + trigger | ✅ | `dbRules.test.ts` | undeclared edge ⇒ `23514`, and the error names the admissible evidence |
| §9 full transition audit trail | `record_status_transition()` trigger | ✅ | `dbRules.test.ts` | written by the **database**; an ad-hoc `UPDATE` is logged too |
| §9 balance never credited from an unverified response | `matchVerifiedCollection` | ✅ | `verification`, `engine` | delivery claiming ₦900,000 against a verified ₦5,000 credits ₦5,000 |
| §12 idempotent processing | `idempotency.ts` | ✅ | `idempotency.test.ts` | replay returns the stored response; different body ⇒ 409 |
| §12 indeterminate never re-executed | `decideIdempotency` + trigger | ✅ | `idempotency`, `dbRules` | not released by TTL, by a changed body, or by the reclamation sweep |
| §12 every inflow linked to the intended merchant | engine attribution | ✅ | `engine.test.ts` | reference then destination account; unattributable ⇒ queue row |
| §12 detect missing / duplicated / reversed | discrepancy queue + `reversed` state | ✅ | `dbRules`, `engine` | duplicate provider txn ⇒ `23505`; reversal is its own state |
| §12 webhook verified before processing | gate order in `engine.ts` | ✅ | `engine.test.ts` | unauthenticated ⇒ nothing persisted, nothing verified, **not acknowledged** |
| Exact minor-unit match, no tolerance | `matchVerifiedCollection` | ✅ | `verification.test.ts` | a one-kobo difference is held exactly as firmly as a large one |

### Five things in Phase 5 that are load-bearing

1. **The rules exist twice, and the drift is tested.** `stateMachine.ts` is where they are authored; migration 0005 repeats them as a table and a trigger. The application check protects the application path — not the psql session, the backfill, or the endpoint written by somebody who has not read the module. `dbRules.test.ts` compares the two edge for edge in both directions.

2. **The audit trail is written by the database.** A transition log the application maintains eventually has gaps. In the trigger, there is no way to change a status without recording it.

3. **`expired` is not terminal.** A payer initiates at 14:59, the sweep expires at 15:00, the transfer settles at 15:04. Without `expired → succeeded` the money would be in our account with no payment to attach it to, and the payer would hold a debit and no receipt.

4. **A webhook that disagrees with the verify does NOT withhold the credit.** It records a discrepancy. Withholding would let anyone able to send an authenticated-looking delivery stop a merchant being paid — "fail closed" applied to a non-authoritative input builds a denial-of-settlement attack.

5. **An `indeterminate` idempotency record is not reclaimable by TTL.** The thing that would release it is not the request path but the reclamation job, whose whole purpose is deleting expired rows. One `DELETE WHERE expires_at < now()` and the double-charge guard is gone for every key at once. A trigger refuses the delete.

### Deliberately deferred from Phase 5

| Item | To phase | Why |
|---|---|---|
| The `PaymentStore` repository (SQL behind the engine port) | 6 | Needs the HTTP layer's transaction scoping; the port is defined and the DB rules it must satisfy are already enforced and tested |
| Reconciliation sweep | 10 | Depends on `listCollections` against real provider data; the `reconciliation` evidence kind and the `missing_locally` / `missing_at_provider` discrepancy kinds are in place |
| Fee computation into `transaction_fees` | 9 | Fee schedule unconfirmed (`FLW-LIMITS-FEES`); the normaliser refuses to derive a net it was not given |
| Ledger postings on credit | 9 | `assert_ledger_balanced` trigger already exists; the engine records the transaction, not the double entry |
| Expiry sweep worker | 6 | `expiry_sweep` evidence and the `payments_nonterminal_idx` index exist; the scheduler does not |
| Settlement status machine | 10 | `settlement_status` is a separate dimension and belongs with settlement |

---

## Phase 6 checklist (per §35)

| Requirement | Implementation | Status | Test | Result |
|---|---|---|---|---|
| §7 `/v1` versioning from day one | `routes/index.ts` | ✅ | `router.test.ts` | every route is `/v1/...` |
| §7.2 documented middleware order | `http/middleware/index.ts` `PIPELINE_ORDER` | ✅ | `api.test.ts` | asserted as a list, and checked again at construction |
| §6 API key verification carried to the edge | `middleware/authenticate.ts` | ✅ | `api.test.ts` | malformed key costs no query; live key on sandbox is its own error code |
| §6 permissions declared per route | `RouteDefinition.permission` | ✅ | `api.test.ts` | read-only key refused a write, and told which scope it lacks |
| §6 no permission check inside a handler | route table + `authorize` stage | ✅ | `security-invariants` | public routes are an asserted list, each with a stated reason |
| §8 idempotency at the API layer | `middleware/idempotency.ts` | ✅ | `api.test.ts` | replay returns stored response; different body ⇒ 409 |
| §8 `indeterminate` never released | Phase 5 decision + DB trigger | ✅ | `api.test.ts` | provider timeout ⇒ 202, key held, retry does not execute |
| §9 status changes carry evidence in-transaction | `payments/store.ts` `declareEvidence` | ✅ | `store.test.ts` | a caller that skips it fails with `app.transition_evidence` |
| §12 webhook verified before processing | `routes/webhooks.ts` → engine | ✅ | `api.test.ts` | unauthenticated ⇒ nothing persisted and **not acknowledged** |
| §12 every inflow linked to a merchant | `findPaymentForCollection` | ✅ | `store.test.ts` | reference then destination account; unattributable ⇒ queue row |
| §14 test/live separation at the edge | `tenantScope` | ✅ | `api.test.ts` | environment comes from the credential; a header may not override it |
| §16 disabled currencies refused | `assertCurrencyEnabled` | ✅ | `api.test.ts` | USD rejected with a reason, read from `currency_config` |
| §25 fail-closed CORS and CSRF | `middleware/transport.ts` | ✅ | `api.test.ts` | unset origin list allows none; cookie write needs an allow-listed Origin |
| §27 error taxonomy on the wire | `respondWithError` | ✅ | `api.test.ts` | no driver error, no SQL, no stack in any body |
| Expiry sweep may only expire | `workers/expirySweep.ts` | ✅ | `store.test.ts`, `expirySweep.test.ts` | `expiry_sweep` evidence on any other target is refused by the database |

### Gaps found during Phase 6 self-audit, and closed

| Gap | Consequence had it shipped | Fix |
|---|---|---|
| A CORS preflight was answered `405` because routing ran before the transport stage, and no route declares `OPTIONS` | **Every browser frontend broken.** All three of them — dashboard, admin, checkout — and the transport middleware handled preflight correctly the whole time, so the bug was invisible in unit tests | Preflight is answered before routing, and only for a path that matches a route |
| `last_used_at` was written as a floating `void promise` | The test suite hung at teardown because the connection closed under an in-flight write; in production a deploy would drop the write and log an alarming error every time | `BackgroundTasks` tracks the work; `drain()` is awaited on SIGTERM and in tests |
| An unrecognised failure returned 500 and logged **nothing** | The response body is deliberately generic — a driver error quotes SQL and connection details — so the original existed nowhere. An outage nobody could diagnose | `AppDeps.onInternalError`, called with the request id that the caller was given |
| `classifyFailure` returned `WorkOutcome<never>`, which admits a `completed` variant it can never produce | Every caller had to narrow away an impossible value before reading `.reason`, and the compiler correctly refused otherwise | Narrowed to `FailureClassification` |

### Two defects the schema caught, not the tests

Both surfaced as 500s from the API and both were the database refusing something that
should never happen:

1. `virtual_accounts_number_key` and `virtual_accounts_tx_ref_key` are unique. The test
   double returned a constant account number and provider reference, so every payment
   after the first failed — and attribution picked whichever payment shared the number.
   The constants were the lie; a real dynamic account is distinct.
2. A duplicate merchant reference is refused by `UNIQUE (business_id, environment,
   reference)`. The response correctly leaked no driver detail, which is why a separate
   test asserts the absence of `duplicate key`, `constraint` and the table name in the body.

### Deliberately deferred from Phase 6

| Item | To phase | Why |
|---|---|---|
| Session login/logout endpoints | 7 | The session machinery and CSRF defence exist; the routes belong with the dashboard that uses them |
| Refunds, payouts, customers, payment-link routes | 7, 9, 10 | The pipeline and the idempotency invariant are in place, and `security-invariants.test.ts` now REFUSES a `:write` route without an idempotency scope — so adding one cannot forget it |
| Outbound merchant webhooks | 8 | `webhook_endpoints` / `webhook_deliveries` exist; signing and retry policy belong together |
| Shared-store rate limiting | 14 | In-memory is per process, so across N instances the effective limit is N × max. Recorded rather than hidden; `RateLimiter` is an interface so a shared store is a constructor argument |
| Per-IP limiting for unauthenticated surfaces | 14 | Belongs with the brute-force work; the webhook path is protected by signature + unique constraint instead |
| `api_logs` request/response recording | 14 | Masking rules are the hard part and belong with the audit work |

---

## Phase 7 checklist (per §35)

| Requirement | Implementation | Status | Test | Result |
|---|---|---|---|---|
| Checkout shows the fee-inclusive transfer amount | `routes/checkout.ts` | ✅ | `checkout.test.ts` | payer sees `amountToTransfer` (₦5,102), never `amount` (₦5,000); the two differ |
| A checkout view never changes state | public GET, `withService` read | ✅ | `checkout.test.ts` | refresh/redirect leaves status `pending`; `succeeded` only from a verified inflow |
| Checkout exposes only a payer's slice | `CheckoutView` | ✅ | `checkout.test.ts` | no business id, no provider refs, no `flutterwave` |
| Session login | `routes/auth.ts` + Phase 3 `login` | ✅ | `session.test.ts` | wrong password and locked account give one identical 401 |
| MFA on login for owner/finance | `auth/mfa.ts`, `mfaVerifyRoute` | ✅ | `session.test.ts` | half-session reads nothing; token **rotates** on completion; code single-use |
| MFA enrolment | `mfaSetupRoute`/`mfaConfirmRoute` | ✅ | `session.test.ts` | secret shown once; enrolled only after a code confirms |
| Session cookie is HttpOnly + Secure + SameSite | `http/cookies.ts` | ✅ | `session.test.ts` | HttpOnly always; SameSite configurable; Secure outside dev |
| Logout revokes server-side | `logoutRoute` | ✅ | `session.test.ts` | token dead even if the cleared cookie is ignored |
| Payment links (CRUD) + public resolve | `routes/paymentLinks.ts` | ✅ | `merchantResources.test.ts` | public view exposes terms only; closed link says so |
| Customers | `routes/customers.ts` | ✅ | `merchantResources.test.ts` | idempotent on email; tenant-isolated |

### Deliberately deferred from Phase 7

| Item | To | Why |
|---|---|---|
| The three frontend apps (`collect-merchant`, `collect-admin`, `collect-checkout`) | later | This phase built the API those apps consume. The React apps are separate deployables and a large surface of their own; the checkout contract they depend on — the fee-inclusive amount — is proven here |
| Create-a-payment-from-a-link (public mutation) | 11/12 | The idempotency middleware keys on a tenant, and a public request has none. Shipping a public mutation with weaker double-submit protection than every authenticated one has would be a regression; it needs a per-link reservation design, recorded in `paymentLinks.ts` |

---

## Phase 8 checklist (per §35)

| Requirement | Implementation | Status | Test | Result |
|---|---|---|---|---|
| Merchant registers a webhook endpoint | `routes/webhookEndpoints.ts` | ✅ | `webhookEndpoints.test.ts` | signing secret shown once, stored encrypted, rotatable |
| Deliveries are signed | `webhooks/signing.ts` | ✅ | `signing.test.ts` | HMAC-SHA256 over `timestamp.body`; a merchant verifies with our published recipe |
| Replay resistance | timestamp under the signature | ✅ | `signing.test.ts` | a stale delivery is rejected before the HMAC is even compared |
| Event enqueued on a state change | `emitWebhookEvent` in the credit tx | ✅ | `dispatcher.test.ts` | no credit without an event, no event without a credit |
| Delivery never blocks the payment path | dispatcher is an out-of-band sweep | ✅ | `dispatcher.test.ts` | the payment transaction only enqueues; sending is a separate pass |
| Retry with capped backoff | `webhooks/policy.ts` | ✅ | `policy.test.ts` | 30s→6h exponential with ±20% jitter; one row per attempt |
| Give up after a limit | `MAX_ATTEMPTS` | ✅ | `policy.test.ts` | exhausted rather than retried forever, so one dead endpoint cannot starve the queue |
| 410 Gone is terminal | `classifyDelivery` | ✅ | `policy.test.ts` | the documented "remove me" signal is obeyed on the first occurrence |
| Auto-disable a dead endpoint | `shouldAutoDisable` | ✅ | `dispatcher.test.ts` | consecutive failures, reset by any success |
| SSRF refusal | `assertSafeWebhookUrl` | ✅ | `webhookEndpoints.test.ts` | metadata IP, private ranges, loopback and internal hosts refused at registration |
| Provider-neutral payload | `paymentEventPayload` | ✅ | `dispatcher.test.ts`, `security-invariants` | the event says `payment.succeeded`, never `flutterwave` |

### Gaps found during the Phase 7–8 self-audit, and closed

| Gap | Consequence had it shipped | Fix |
|---|---|---|
| The DELETE endpoint route would have tripped the idempotency-scope guard | The suite would fail, or the guard would be loosened to a blanket exception | The guard now skips DELETE explicitly — DELETE is idempotent by HTTP semantics — while still requiring a scope on POST/PUT/PATCH |
| The plaintext-URL refusal is off in development | A test asserting the refusal passed only by accident of environment | The refusal is now asserted against a **sandbox** app (the production posture), with a companion test pinning the dev exemption |

### Deliberately deferred from Phase 8

| Item | To | Why |
|---|---|---|
| DNS-rebinding-proof egress | 14 / infra | `assertSafeWebhookUrl` blocks literal internal addresses, not a hostname that resolves to one only at send time. Recorded as `WEBHOOK-EGRESS-SSRF`; the `WebhookTransport` interface is the seam a proxy plugs into |
| Outbound delivery log in the merchant dashboard | 11 | The `webhook_deliveries` attempt history exists and is queryable; surfacing it is dashboard work |

---

## Phase 9 checklist (per §35)

| Requirement | Implementation | Status | Test | Result |
|---|---|---|---|---|
| §20 double-entry ledger | `payments/ledger.ts` | ✅ | `ledger.test.ts` | every posting is a balanced group; balance derived, never stored |
| §20 ledger written in the financial transaction | `postCollectionCredit` in `creditCollection`'s tx | ✅ | `ledger.test.ts` | credit and its entries commit or roll back together |
| §20 balance is database-enforced | `assert_ledger_balanced` deferred trigger | ✅ | `ledger.test.ts` | an unbalanced group is refused at commit even when the app tries |
| §18 platform fee from configured rules | `computePlatformFee` | ✅ | `ledger.test.ts` | basis points + flat + cap/floor; **zero when no rule** — never a guessed rate |
| `FLW-LIMITS-FEES` — provider fee never assumed | provider-reported only | ✅ | `ledger.test.ts` | uses `verified.providerFee`; none reported ⇒ none posted, flagged for settlement |
| Merchant balance | `merchantBalance` + `GET /v1/balance` | ✅ | `balance.test.ts` | sum over the merchant's payable entries; finance-gated; tenant-isolated |
| Money is integer minor units | throughout | ✅ | `ledger.test.ts` | basis points and minor units; no float in a fee or balance |

## Phase 10 checklist (per §35)

| Requirement | Implementation | Status | Test | Result |
|---|---|---|---|---|
| §19 detect missing / duplicated / reversed / mismatched | `reconcile()` | ✅ | `reconciliation.test.ts` | five finding kinds, exact minor-unit comparison, signed delta |
| §19 reconciliation is safe to re-run | `recordReconciliationRun` | ✅ | `reconciliationRun.test.ts` | moves no money; dedups open discrepancies across re-runs |
| §19 findings become an actionable queue | `payment_discrepancies` | ✅ | `reconciliationRun.test.ts` | attributable findings queued; unattributable money stays in the run record |
| Settlement recorded and reconciled | `recordSettlement` | ✅ | `reconciliationRun.test.ts` | posts asset movement per disclosed member; balance-enforced |
| Do not assume settlement structure | membership-gated posting | ✅ | `reconciliationRun.test.ts` | no membership ⇒ stored but nothing posted or attributed |
| Live provider/settlement pulls | `listCollections` / settlements | 🔴 blocked | `[BLOCKED:FLW-CRED]`, `[BLOCKED:FLW-SETTLEMENT-APPROVAL]` | classifier and posting proven with doubles; live reads await credentials |

### Two decisions in Phases 9–10 worth stating

1. **Per-merchant ledger accounts, not platform-NULL ones.** The ledger tables are
   tenant-scoped by RLS, so a NULL-`business_id` account is invisible to the `collect_app`
   role that runs the credit. Making every account per-merchant keeps the credit under
   `collect_app` with RLS intact and makes a balance a naturally isolated query. Platform
   revenue is a service-role aggregate, an admin concern.
2. **Settlement never touches the merchant payable.** What we owe a merchant is accrued at
   collection. Settlement is our own asset moving from `provider_clearing` to
   `settled_cash`, and the point at which the provider's fee — left unreconciled because we
   do not assume it — is finally revealed and posted as an expense. Getting settlement
   wrong cannot misstate a merchant's balance.

### Deliberately deferred from Phases 9–10

| Item | To | Why |
|---|---|---|
| Platform-default fee rules (business-agnostic) | later | A NULL-business `fee_rules` row needs service-role resolution; today only merchant-specific rules apply and the default is zero |
| Aggregate settlement attribution without membership | when confirmed | Attributing a lump settlement to merchants without the provider disclosing membership would assume structure we have not confirmed (`FLW-SETTLEMENT-APPROVAL`) |
| Scheduled reconciliation worker | 14 | The run function exists and is tested; the scheduler and the live provider pull belong with the ops/credentials work |
| Settlement + reconciliation dashboards | 11 | Data and queries exist; surfacing them is dashboard work |

---

## Phase 11 checklist (per §35)

The merchant dashboard is a standalone deployable, `artifacts/collect-merchant`
(React 19 + Vite + wouter, plain CSS, no framework beyond routing). It is a **separate**
app from `collect-admin` and `collect-checkout` — the burned-once lesson that an admin
surface must never share a bundle or a domain with a customer surface. It reads the real
Collection API over `credentials: "include"` session cookies; there is no other data source.

| Requirement (§23) | Implementation | Status | Test | Result |
|---|---|---|---|---|
| Dashboard shows only real backend data | `lib/api.ts` `CollectClient` | ✅ | `api.test.ts` | every page is a `useApi` read of a live endpoint; no seeded/sample statistics anywhere |
| Balance surfaced from the ledger | `pages/Overview.tsx` → `GET /v1/balance` | ✅ | `api.test.ts`, `money.test.ts` | derived balance rendered in minor units; no client-side recomputation |
| Money never loses precision in the browser | `lib/money.ts` `formatMinor` | ✅ | `money.test.ts` | integer-safe formatting; `parseMajorToMinor` rejects excess precision; display has no inverse |
| Payments / transactions / customers / links | `pages/*.tsx` | ✅ | `api.test.ts` | each a tenant-scoped read; empty state distinguished from error |
| Discrepancy queue is visible | `pages/Discrepancies.tsx` → `GET /v1/discrepancies` | ✅ | `apiReference.test.ts` | read-only surface of `payment_discrepancies`; the dashboard never resolves or moves money |
| A pending (202) provider result is not a failure | `lib/api.ts` | ✅ | `api.test.ts` | 202 maps to `isPending`, never an error; refresh cannot mutate |
| Session-aware navigation | `App.tsx`, `lib/session.ts` | ✅ | `session.test.ts` | a half-completed MFA session is granted no permissions; nav reflects `can(...)` |
| Sign-in with MFA + enrolment | `pages/SignIn.tsx` | ✅ | `session.test.ts` | password → MFA challenge → enrolment path; mirrors the backend session contract |

## Phase 12 checklist (per §35)

The developer dashboard is **folded into `collect-merchant`** as its "Developers" and
"API reference" sections rather than a fourth app: API keys are merchant-owned resources,
managed from the merchant's own authenticated surface. The three deployables remain
merchant / admin / checkout. Backend support is `routes/apiKeys.ts`.

| Requirement (§24) | Implementation | Status | Test | Result |
|---|---|---|---|---|
| Merchant creates an API key | `createApiKeyRoute` (`POST /v1/api_keys`) | ✅ | `apiKeys.test.ts` | idempotent (`api_keys.create`); scopes validated as a subset of the API-key-permissible set |
| The secret is shown exactly once | `createApiKeyRoute` returns `secret`; `pages/Developers.tsx` | ✅ | `apiKeys.test.ts` | stored hashed, never retrievable; the UI surfaces it as copy-now-only, same contract as a webhook secret |
| A leaked key cannot mint keys | authorize stage refuses `api_keys:*` for an API-key actor | ✅ | `apiKeys.test.ts` | key management is session-only; `api_keys:write` is deliberately not an API-key scope |
| List / revoke keys | `listApiKeysRoute`, `revokeApiKeyRoute` | ✅ | `apiKeys.test.ts` | only `last4` ever exposed; revoke resolves the public id inside the tenant scope, so no cross-merchant revoke |
| Webhook endpoints managed from the dashboard | `pages/Developers.tsx` → Phase 8 routes | ✅ | (backend `webhookEndpoints.test.ts`) | register/rotate/deactivate; signing secret shown once; SSRF-refused at registration |
| API reference generated from the real API | `lib/apiReference.ts`, `pages/ApiReference.tsx` | ✅ | `apiReference.test.ts` | reference is a data manifest of implemented endpoints; no aspirational/undocumented routes |
| Discrepancies readable via API | `listDiscrepanciesRoute` (`GET /v1/discrepancies`) | ✅ | `apiKeys.test.ts` | `settlements:read` (a money-handling scope); read-only |

### Gaps found during the Phase 11–12 self-audit, and closed

| Gap | Consequence had it shipped | Fix |
|---|---|---|
| The API client treated only `!response.ok` as failure | A `202 Accepted` (provider result still indeterminate) would have been read as a success payload, so a still-pending payment could render as complete | `CollectClient` throws `ApiError` whenever the envelope signals an error **even when `response.ok`**, and maps `202` to an explicit `isPending` state that is never a failure |
| A half-MFA session could expose permission-gated nav | The UI might offer a control the backend would then refuse, a confusing dead end and an information leak about what exists | `lib/session.ts` grants a half-completed session **no** permissions; `can(...)`/`canUseDeveloperTools(...)` are false until MFA completes |
| `api_keys:*` might be requestable as an API-key scope | A leaked secret key could escalate by minting fresh keys | Verified `api_keys:*` is absent from `API_KEY_SCOPES`; the authorize stage refuses it for an API-key actor, and `apiKeys.ts` relies on that guard rather than re-checking |

### Deliberately deferred from Phases 11–12

| Item | To | Why |
|---|---|---|
| `collect-admin` and `collect-checkout` React apps | later | This batch built the merchant app and the developer surface it owns. The other two deployables are separate surfaces; the checkout contract (fee-inclusive `amountToTransfer`) is already proven in `routes/checkout.test.ts` |
| Create-a-payment-from-a-link (public mutation) | later | Still needs the per-link reservation design recorded in `paymentLinks.ts`; a public mutation must not have weaker double-submit protection than the authenticated ones |
| Rich charts / analytics widgets | 11-follow-up | The data is queryable; visualisation is additive and must never fabricate a statistic the backend did not return |
| Shared money/session package extraction | after PR #191 | `collect-merchant/lib/money.ts` mirrors the backend minor-unit discipline; convergence tracked with the api-server money-module refactor |

---

## Phase 15 checklist (per §35)

Three end-to-end suites in `src/__tests__/`, exercising the real HTTP pipeline against real
Postgres. Every one asserts the money, the ledger and the merchant's view **together** — which is
how both Phase 15 defects were found.

| Requirement (§29, §30) | Implementation | Status | Test | Result |
|---|---|---|---|---|
| The complete flow, in one run | `e2e-financial-flow.test.ts` | ✅ | 3 tests | payment → account → webhook → verify → credit → ledger → balance → outbound event → audit, asserted link by link |
| Payer is quoted the fee-inclusive amount | same | ✅ | `e2e-financial-flow` | ₦5,102 quoted against a ₦5,000 request, and the two asserted different |
| Balance equals the ledger, independently computed | same | ✅ | `e2e-financial-flow` | endpoint answer compared against a raw SQL sum of the payable account |
| Duplicate provider events credit once | `e2e-failure-modes.test.ts` | ✅ | 23 tests | same event id ⇒ `duplicate`; a *different* id for an already-credited payment ⇒ `duplicate`; ledger unchanged both times |
| Provider verification failures never credit | same | ✅ | same | declined, indeterminate and verify-error each leave zero ledger rows and the balance untouched |
| Amount/currency disagreement holds | same | ✅ | same | under-payment, over-payment and currency mismatch all `held` with an open discrepancy, never credited |
| Unauthenticated / malformed deliveries persist nothing | same | ✅ | same | 401 not acknowledged, 400 before any store touch, row counts unchanged |
| Idempotency under retry | same | ✅ | same | replay returns the stored response (`x-idempotent-replay`), different body ⇒ 409, `indeterminate` held and not re-executed |
| Authorization boundaries | same | ✅ | same | cross-tenant ⇒ 404 (never 403), missing scope ⇒ 403, unauthenticated ⇒ 401, revoked key dead next request |
| No inconsistent balance or unbalanced ledger, ever | same | ✅ | same | five sweeps: unbalanced refused **at COMMIT by the database**, no unbalanced group, no mixed currency, no negative payable, no success without a posting |
| Reconciliation detects but never moves money | `e2e-reconciliation-settlement.test.ts` | ✅ | 12 tests | mismatch / missing / reversed each queue an item with the balance asserted unchanged; re-runs do not stack |
| Settlement never touches the payable | same | ✅ | same | disclosed member posts `settled_cash` + `provider_fee_expense`; payable unchanged; no-membership stored-not-posted; re-record idempotent |
| Blocked paths stay blocked | same | 🔴 | 3 blocked + reporting test | live listing (`FLW-CRED`), real settlement (`FLW-SETTLEMENT-APPROVAL`), settled-vs-collection fee (`FLW-LIMITS-FEES`) |

## Phase 16 checklist (per §35)

| Requirement | Where | Status |
|---|---|---|
| §-by-§ matrix against every prompt requirement | `REQUIREMENTS-AUDIT.md` §1 | ✅ 35 rows, each with the test that establishes it |
| Every passing test enumerated | `REQUIREMENTS-AUDIT.md` (counts) + "Tests" below | ✅ 986 across 51 files |
| Every blocked dependency reported | `REQUIREMENTS-AUDIT.md` §3 | ✅ 17 tests, 8 blockers, all documented |
| Every limitation stated | `REQUIREMENTS-AUDIT.md` §4 | ✅ 6 limitations, none hidden |
| Gaps: built vs not built | `REQUIREMENTS-AUDIT.md` §5 | ✅ incl. 7 permissions with no route yet |
| Defects disclosed | `REQUIREMENTS-AUDIT.md` §6 | ✅ 2, both fixed, one with a verified regression guard |
| What the audit does NOT claim | `REQUIREMENTS-AUDIT.md` §7 | ✅ no live provider, load, deployment or visual verification |

### Defects found by Phase 15

| # | Defect | Severity | Fix |
|---|---|---|---|
| D1 | `creditCollection` never set `gross_amount_minor` / `net_amount_minor` / `platform_fee_minor`, so the transaction kept the **requested** amount while the payer had sent the **fee-inclusive** amount the ledger credited | **Material.** Reconciliation would report a false `amount_mismatch` on *every* fee-inclusive collection, and `GET /v1/transactions` returned `netAmount: 0` for every successful transaction — a ₦0.00 net shown to merchants on money they had received | `postCollectionCredit` now runs first and the transaction row records gross from the verification and net/platform fee **from the posting result**, so the row and the ledger cannot drift. Regression guard verified to fail without the fix |
| D2 | `dispatcher.test.ts` dispatched at a hardcoded `12:05:00Z` while deliveries enqueue on the real clock | Test-only, but a daily false failure: all 7 dispatch assertions failed from 12:05 UTC onwards (observed passing 11:58, failing 12:08) | One derived clock (`dispatchNow`) replacing all seven instants, with the reason recorded in the file; no other test file uses a hardcoded injected clock |

### Deliberately deferred from Phases 15–16

| Item | To | Why |
|---|---|---|
| `collect-checkout` and `collect-admin` apps | UI/UX phase and beyond | The checkout **API** is proven (`checkout.test.ts`); the deployables are separate surfaces |
| Refunds / payouts / disputes / team / KYB APIs | later phases | Tables and RBAC exist; no service or route yet — enumerated in `REQUIREMENTS-AUDIT.md` §5 |
| Clock injection on the credit path | when next touched | `creditCollection` uses wall-clock `new Date()`; a `now` option on `createPaymentStore` is the fix. Recorded as the root cause behind D2 |
| Load / performance testing | ops | No load test was run; the audit says so explicitly |

---

## Phase 13 checklist (per §35)

Currency availability and payment-method capability are configuration, resolved by
`payments/capability.ts` and read from the database — not hard-coded, and not assumed of
the provider.

| Requirement (§16, §17) | Implementation | Status | Test | Result |
|---|---|---|---|---|
| NGN enabled; USD/EUR/GBP represented but disabled | `currency_config` seed (unchanged) | ✅ | `capability.test.ts`, `config.test.ts` | NGN `enabled=true`; USD/EUR/GBP present, `enabled=false` |
| Enabling a currency is configuration, not code | `assertCurrencyEnabled` reads `currency_config` | ✅ | `capability.test.ts` | a disabled currency fails with a reason; no allow-list constant |
| Backend refuses collection in a disabled/unsupported currency | `assertCollectionAllowed` in `createPayment`; `assertCurrencyEnabled` in link creation | ✅ | `api.test.ts` (USD 400), `merchantResources.test.ts` | a disabled currency is refused at payment AND at link creation, not only in the UI |
| `provider_capabilities` stays empty until confirmed | `resolveCollectionCapability` reads it; nothing seeds it | ✅ | `capability.test.ts` | no row is written; an absent row means unconfirmed |
| Unconfirmed capability is refused in production, permitted in sandbox | `resolveCollectionCapability` environment branch | ✅ | `capability.test.ts` | production refuses (`capability_unconfirmed`); sandbox permits (`confirmed:false`) so integration proceeds; the adapter's own capability still gates the real call |
| USD/EUR/GBP can be enabled later without an engine change | a confirmed `provider_capabilities` row flips the decision | ✅ | `capability.test.ts` | inserting an enabled row makes production `allowed:confirmed`; no code path changed |
| The dashboard reads availability, not a hard-coded list | `GET /v1/currencies` + `collect-merchant/lib/currencies.ts` | ✅ | `config.test.ts`, `currencies.test.ts` | availability comes from the API; disabled currencies shown as not-yet-enabled, not hidden |

## Phase 14 checklist (per §35)

Security is applied per-feature throughout; this phase is the consolidation: the audit
facility built in Phase 3 is finally invoked, and the transport gets its brute-force and
HSTS hardening plus an access log.

| Requirement (§25, §26, §28) | Implementation | Status | Test | Result |
|---|---|---|---|---|
| §26 privileged actions are audited | `audit/context.ts` `auditFromRequest`, wired into every privileged route | ✅ | `audit/wiring.test.ts` | rows land for login (success/failed), API key create/revoke, webhook endpoint changes, MFA, logout, payment creation |
| §26 the trail never carries a secret | `recordAudit` `redactSecrets` + callers pass only descriptors | ✅ | `audit/wiring.test.ts` | the API-key secret appears in no audit row |
| §26 a failed login does not enumerate | failed/locked login audited with no business named | ✅ | `audit/wiring.test.ts` | `business_id` null, actor `system`, attempted email as the label |
| §25 brute-force resistance on auth | per-IP limiter on the auth endpoints (`rateLimit.ts`) | ✅ | `hardening.test.ts` | a spent per-IP budget returns 429 before the handler; authenticated calls are unaffected |
| §25 HSTS where HTTPS is required | `transport.ts` `hstsHeader` | ✅ | `hardening.test.ts` | sent in production/sandbox; absent in development so it cannot pin HTTPS on localhost |
| §28 request access log | `http/apiLog.ts` + `handleRequest` capture | ✅ | `hardening.test.ts` | one `api_logs` row per request; a success stores no body; a failure stores the masked error code |
| Audit/log writes never fail a request | background dispatch + `recordAudit`/`writeApiLog` swallow | ✅ | full suite | a logging failure is stderr, never a customer-facing error |

### Gaps found during the Phase 13–14 self-audit, and closed

| Gap | Consequence had it shipped | Fix |
|---|---|---|
| Enablement was enforced only at payment creation, not at payment-link creation | A merchant could create a link in a disabled currency that could never be paid — a dead end discovered only by a payer | `createPaymentLinkRoute` now calls `assertCurrencyEnabled`, refusing the link up front |
| The access log's `environment` column is NOT NULL, but an unauthenticated request has no tenant | Every unauthenticated request's `api_logs` write would fail silently, so 401s and probes — the rows an incident review most wants — would be missing | `recordApiLog` falls back to the deployment's own environment (`deps.environment`) |
| A capability gate keyed only on the adapter would let production collect on an unconfirmed capability | Real money moved on an assumption about provider support | Production requires a confirmed `provider_capabilities` row; sandbox stays permissive for integration, and the adapter capability still gates the real call |

### Deliberately deferred from Phases 13–14

| Item | To | Why |
|---|---|---|
| A currency/capability admin mutation surface | with `collect-admin` | Enabling a currency or recording a confirmed capability is a service-role/admin write; the read side and the enforcement exist now, the admin UI belongs with that app |
| Shared rate-limit store (Redis) | pre-production infra | `OPS-RATE-LIMIT-STORE`: both limiters are per-process; the `RateLimiter` interface is the swap point. Per-IP auth limiting is now present but shares that limitation |
| DNS-rebinding-proof webhook egress | 15 / infra | `WEBHOOK-EGRESS-SSRF`, unchanged: literal-address refusal at registration stands; a resolving transport or egress proxy is the fix |
| `api_logs` retention / rotation | ops | The rows accrue; a retention policy (`DATA_RETENTION_POLICIES`) is an operational decision, recorded not implemented |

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
| Passing | **986** |
| Blocked (external dependency, reported) | **17** |
| Failing | **0** |
| Test files | **51** |

### Frontend tests — 178 passing across four packages

All node-env pure tests, no jsdom, mirroring the `pulsepay-web` convention. Full detail in
`DESIGN-SYSTEM.md`.

| Package | Tests | What they establish |
|---|---|---|
| `collect-ui` | **95** | class/variant composition; the single money formatter (integer-exact, and asserted to export **no** inverse); the status→tone table (indeterminate is never a warning); theme resolution (`system` writes no attribute); nav activation; **and 23 WCAG contrast pairings measured in both themes** |
| `collect-merchant` | **41** | API client (202 ⇒ pending), money input parsing, session gating, API-reference manifest, currency availability |
| `collect-checkout` | **29** | `amountToSend` returns the fee-inclusive figure and never the order total; five payer phases with `verifying` distinct from failed; unknown status fails closed; poll back-off; **and that the client exposes only `get`** |
| `collect-admin` | **13** | the surface manifest cannot claim availability without naming an endpoint, and must declare what each blocked surface waits for |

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
| `__tests__/security-invariants.test.ts` | 19 | source-level guards: `sql.raw`, migration coverage, error taxonomy, **provider boundary** |
| `config/flutterwave.test.ts` | 23 | key/environment assertion, unconfigured state, no default structure |
| `providers/flutterwave/v3/client.test.ts` | 21 | HTTP, error classification, timeout → indeterminate on money-moving calls |
| `providers/flutterwave/v3/normalise.test.ts` | 47 | exact money parsing, status mapping, both webhook event spellings |
| `providers/flutterwave/adapter.test.ts` | 42 | capabilities, strategies, split refusal, unconfigured provider |
| `providers/registry.test.ts` | 15 + 3 blocked | fails closed in every direction; no default anywhere |
| `payments/stateMachine.test.ts` | 27 | evidence rules, late arrivals, reversal, table-wide invariants |
| `payments/verification.test.ts` | 24 | the five gates; webhook can never credit; over/underpayment held |
| `payments/idempotency.test.ts` | 31 | `indeterminate` never released, not even by TTL; fingerprinting |
| `payments/dbRules.test.ts` | 32 | SQL and TypeScript rule tables agree; triggers and constraints |
| `payments/engine.test.ts` | 25 | gate ORDER, and every call the engine must refrain from making |
| `payments/store.test.ts` | 38 | evidence supplied in-transaction; scope split; attribution; sweep |
| `payments/collection.test.ts` | — | covered through `http/api.test.ts` |
| `http/router.test.ts` | 23 | hostile paths: `%2F`, traversal, NUL, malformed encoding, duplicates |
| `http/api.test.ts` | 57 | the pipeline end to end: auth, scopes, idempotency, isolation, webhook, CORS |
| `workers/expirySweep.test.ts` | 12 | expiry only; no overlap; survives a failed pass |
| `auth/*` (session via routes) | — | covered through `routes/session.test.ts` |
| `routes/session.test.ts` | 16 | login, MFA verify + enrol, token rotation, logout, /me, CSRF |
| `routes/checkout.test.ts` | 10 | **fee-inclusive transfer amount**, read-only, public, minimal disclosure |
| `routes/merchantResources.test.ts` | 14 | customers (idempotent upsert), payment links, public link resolve |
| `webhooks/signing.test.ts` | 11 | HMAC over timestamp+body, replay rejection, tamper rejection |
| `webhooks/policy.test.ts` | 7 | retry/exhaust/410, capped backoff with jitter, auto-disable |
| `webhooks/dispatcher.test.ts` | 10 | emit-on-credit atomic; sign round-trip; retry; exhaust; auto-disable |
| `routes/webhookEndpoints.test.ts` | 11 | secret shown once; SSRF refusal; rotation; deactivate-not-delete |
| `payments/ledger.test.ts` | 12 | balanced postings, provider-reported fee only, cap, DB-enforced balance, idempotent |
| `routes/balance.test.ts` | 4 | balance derived from the ledger; finance-gated; tenant-isolated |
| `routes/apiKeys.test.ts` | 7 | key create (session-only, idempotent)/list/revoke; `last4`-only; discrepancies read via `settlements:read` |
| `payments/capability.test.ts` | 7 | currency enablement; sandbox-permissive vs production-confirmed capability; confirmed row flips production; disabled row refuses |
| `routes/config.test.ts` | 2 | `GET /v1/currencies` authenticated; every represented currency with enablement + display metadata |
| `audit/wiring.test.ts` | 4 | audit rows land for login (success/failed), API key create+revoke (no secret), webhook create |
| `http/hardening.test.ts` | 6 | per-IP auth 429; authed calls unlimited; HSTS present/absent; `api_logs` success + error-code rows |
| `__tests__/e2e-financial-flow.test.ts` | 3 | the whole flow in one run; gross/net regression guard; balance = an independent SQL sum of the ledger |
| `__tests__/e2e-failure-modes.test.ts` | 23 | duplicates, declines, indeterminate, under/overpay, currency mismatch, unauthenticated, malformed, idempotency, authorization, five ledger-consistency sweeps |
| `__tests__/e2e-reconciliation-settlement.test.ts` | 12 + 3 blocked | reconciliation detects without moving money; settlement posts only on disclosed membership and never touches the payable |
| `payments/reconciliation.test.ts` | 10 | pure classifier: missing/mismatch/reversed/duplicate, signed delta |
| `payments/reconciliationRun.test.ts` | 17 + 2 blocked | run persistence, discrepancy queue, dedup, settlement posting |
| `__tests__/blocked-by-provider.test.ts` | 2 + 9 blocked | blocker registry complete, reported, and documented |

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
| confirms whether a virtual-account inflow can be split | `FLW-VA-SPLIT` |
| confirms the exact fee and VAT on a collection and a payout | `FLW-LIMITS-FEES` |
| a real sandbox key builds a provider that reaches the API | `FLW-CRED` |
| the confirmed structure provisions a merchant | `FLW-MERCHANT-STRUCTURE` |
| a payout from the whitelisted address is not IP-rejected | `FLW-EGRESS-IP` |
| pulls the real provider listing for a window and reconciles it | `FLW-CRED` |
| records a real settlement and reconciles its membership | `FLW-SETTLEMENT-APPROVAL` |
| reconciles a window against a LIVE listing rather than an injected one (E2E) | `FLW-CRED` |
| reads a REAL settlement report and reconciles it end to end (E2E) | `FLW-SETTLEMENT-APPROVAL` |
| confirms the settled provider fee equals the fee reported at collection (E2E) | `FLW-LIMITS-FEES` |

Totals by blocker: `FLW-CRED` 5, `FLW-SETTLEMENT-APPROVAL` 3, `FLW-LIMITS-FEES` 2,
`FLW-MERCHANT-STRUCTURE` 2, `FLW-EGRESS-IP` 2, `FLW-METHODS` 1, `FLW-WEBHOOK-SIG` 1,
`FLW-VA-SPLIT` 1 — **17 tests, 8 blockers**.

---

## Tracked future refactors

| Item | Why deferred | Trigger to revisit |
|---|---|---|
| Converge `collect-api/src/money` with `api-server/src/money.ts` into a shared package | Extraction from `api-server` is deferred while mobile PR #191 is active; Collect additionally needs multi-currency minor units and integer basis points, which the NGN/kobo module does not have | after PR #191 merges |
| Share the inbound webhook pipeline as a package | same conflict constraint | after PR #191 merges |

### Files touched outside `artifacts/collect-api`

Phases 11–12 add a new deployable, `artifacts/collect-merchant`, and touch `pnpm-lock.yaml`
(a package was added). Phases 13–14 touch only `artifacts/collect-api` and
`artifacts/collect-merchant` (a new currency read and its dashboard surface) — **no new
dependency**, so `pnpm-lock.yaml` is unchanged by this batch. `artifacts/*` is already a
workspace glob, so **`pnpm-workspace.yaml` needed no edit**, and `lib/db`,
`artifacts/api-server`, `artifacts/pulsepay-web` and `artifacts/pulsepay-mobile` remain
untouched — the protected-path check
`git status --short -- artifacts/api-server artifacts/pulsepay-web artifacts/pulsepay-mobile lib/ pnpm-workspace.yaml tsconfig.base.json railway.toml vercel.json`
returns nothing.

---

## Deviations from the prompt, and why

| Prompt text | Deviation | Reason |
|---|---|---|
| §2 "do not create duplicate systems" | A Collect-local money module parallels `api-server/src/money.ts` | Multi-currency requirement (§16) + owner instruction not to extract while PR #191 is active. Convergence tracked above. |
| §34 phase order | Security (§25) and testing (§29) are applied continuously, not only in Phases 14–15 | Prompt §23/§25 require security "built per-feature, not bolted on". Phases 14–15 remain as consolidated audit gates. |

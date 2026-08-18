# PulsePay Payment Collection — Phase 16 Requirements Audit

**Purpose.** Prove, requirement by requirement, what was built, what verifies it, and what is
still outstanding — with evidence rather than assertion. Every "complete" below names the test
that establishes it; every gap is stated as a gap.

**Audited at:** Phase 16, after the Phase 15 integration/E2E and failure-testing gate.

| | |
|---|---|
| Backend test files | **52** |
| Backend tests passing | **998** |
| Backend tests blocked (external dependency, reported) | **17** |
| Backend tests failing | **0** |
| Merchant dashboard tests passing | **41** |
| Typecheck | clean — `collect-api`, `collect-merchant`, workspace libs |
| Merchant build | succeeds (212 KB JS / 66.8 KB gzip) |
| `collect` schema tables | 46 |
| Backend source (non-test) | 98 files, ~19.8k lines |
| Backend tests | 51 files, ~16.9k lines |
| Merchant frontend | 25 files, ~2.0k lines |
| Public API surface | 31 routes, all `/v1`-prefixed |
| Defects found in Phase 15 | **2**, both fixed (§ "Defects" below) |

**Verdict: the Phase 15 gate PASSES.** The complete financial flow is proven end to end, every
provoked failure leaves the ledger balanced and the merchant balance untouched, and no blocked
provider dependency was removed or faked to achieve it.

---

## 1. Requirement matrix

Status: ✅ complete · ⚠️ partial (scope stated) · 🔴 blocked by an external dependency

| § | Requirement | Status | Evidence | Notes |
|---|---|---|---|---|
| §1 | Do not replace working systems unnecessarily | ✅ | `ARCHITECTURE.md` §2 reuse table | Consumer neobank untouched; one deliberate divergence (money module) recorded in Deviations |
| §2 | Repository audit before building; no duplicate systems | ✅ | `ARCHITECTURE.md` §2 (counts re-derivable per `HANDOFF.md` §8) | Collect is a new service; `lib/db`, `api-server`, `pulsepay-web`, `pulsepay-mobile` never modified |
| §3 | Separate product from the consumer app | ✅ | **`product-separation.test.ts` (12)**, protected-path check, `security-invariants` | **Now enforced, not just intended:** no imports either direction, no Collect surfaces in the consumer app, no Collect entry in the consumer deploy files, three independently deployable apps with distinct ports/domains and no `APP_TARGET` flag. Includes a non-vacuity assertion |
| §4 | PulsePay-branded abstraction; provider never exposed to merchants | ✅ | `security-invariants.test.ts` (24), `e2e-financial-flow.test.ts` | Outbound payload asserted free of `flutterwave`; wire vocabulary confined to the adapter directory |
| §5 | Provider abstraction; no Wema/Providus coupling | ✅ | `registry.test.ts` (18 + 3 blocked), `security-invariants` | Only the registry may import the adapter — enforced structurally, not by convention |
| §6 | Multi-merchant isolation, server-enforced | ✅ | `tenant-isolation.test.ts` (19), `client.test.ts` (19), `e2e-failure-modes.test.ts` | RLS + `FORCE ROW LEVEL SECURITY`; cross-tenant read/IDOR/update/delete/insert all refused; cross-tenant read answers 404 not 403 |
| §7 | Flutterwave v3 subaccount architecture, version isolated | ✅ | `adapter.test.ts` (42), `client.test.ts` (21), `normalise.test.ts` (47) | v3 pinned deliberately; `FLW-VA-SPLIT` refused rather than faked |
| §8 | Retrieve and normalise provider data | ✅ | `normalise.test.ts` (47), `verification.test.ts` (24) | Exact money parsing; both webhook event spellings; unknown currency rejected |
| §9 | Database / domain model | ✅ | `schema-invariants.test.ts` (16), `schema-constraints.test.ts` (34), `schema-drift.test.ts` (5) | 46 tables; every `*_minor` is `bigint`; no float anywhere; currency stored with every amount |
| §10 | Transaction model and full lifecycle | ⚠️ | `stateMachine.test.ts` (27), `dbRules.test.ts` (32), `store.test.ts` (38) | Lifecycle + transition evidence DB-enforced. Reversal/refund/chargeback **states and tables exist**; the refund/dispute **APIs are not built** (see Gaps) |
| §11 | Payment engine | ✅ | `engine.test.ts` (25), `verification.test.ts` (24), `e2e-*` | Five gates in order; engine asserted on the calls it must *refrain* from making |
| §12 | Merchant-facing API | ✅ | `api.test.ts` (57), `router.test.ts` (24) | 31 routes, all `/v1`; hostile paths rejected; public route list is a security test |
| §13 | API keys | ✅ | `auth/apiKeys.test.ts` (25), `routes/apiKeys.test.ts` (7) | Hash-only + pepper, `last4` shown, secret shown once, revocation effective next request |
| §14 | Test/live isolation | ✅ | `client.test.ts` (19), `api.test.ts`, `schema-invariants` | Environment is in RLS, not just a column; a header cannot override the credential's environment |
| §15 | Webhook system (inbound + outbound) | ⚠️🔴 | `signing.test.ts` (9), `policy.test.ts` (9), `dispatcher.test.ts` (10), `webhookEndpoints.test.ts` (11) | Complete and proven, except the **inbound signature scheme** which is `FLW-WEBHOOK-SIG` |
| §16 | Multi-currency; NGN only enabled | ✅ | `capability.test.ts` (7), `config.test.ts` (2), `currencies.test.ts` (frontend) | NGN enabled; USD/EUR/GBP represented + disabled; enabling is configuration |
| §17 | Capability-driven payment methods | ✅🔴 | `capability.test.ts` (7), `adapter.test.ts` | Resolution built; `provider_capabilities` **deliberately empty** — production refuses unconfirmed (`FLW-METHODS`) |
| §18 | Fees | ✅🔴 | `ledger.test.ts` (12), `e2e-financial-flow.test.ts` | Platform fee from configured rules, default **zero**; provider fee **provider-reported only** (`FLW-LIMITS-FEES`) |
| §19 | Settlement / reconciliation | ✅🔴 | `reconciliation.test.ts` (10), `reconciliationRun.test.ts` (9 + 2 blocked), `e2e-reconciliation-settlement.test.ts` (12 + 3 blocked) | Detection + persistence + membership-gated posting proven; live reads are `FLW-CRED` / `FLW-SETTLEMENT-APPROVAL` |
| §20 | Double-entry ledger, immutable, balanced | ✅ | `ledger.test.ts` (12), `schema-constraints.test.ts`, `e2e-failure-modes.test.ts` | Balance **DB-enforced** by deferred trigger; append-only; balance derived never stored |
| §21 | Checkout | ⚠️ | `checkout.test.ts` (10) | API complete and proven (fee-inclusive `amountToTransfer`, read-only, minimal disclosure). The **`collect-checkout` app is not built** |
| §22 | Payment links | ⚠️ | `merchantResources.test.ts` (14) | CRUD + public resolve complete. **Create-payment-from-link (public mutation) deferred** — needs a non-tenant idempotency design |
| §23 | Merchant dashboard | ✅ | 41 frontend tests; `collect-merchant` builds | Real API only; honest empty states; no fabricated statistic |
| §24 | Developer dashboard + documentation | ✅ | `routes/apiKeys.test.ts` (7), `apiReference.test.ts` (frontend) | API keys, webhook endpoints, API reference generated from implemented endpoints |
| §25 | Security | ✅ | `security-invariants.test.ts` (24), `hardening.test.ts` (6), `transport`/`api.test.ts` | Fail-closed CORS, cookie-surface CSRF, HTTPS refusal, HSTS, per-credential + per-IP rate limits, SSRF refusal, opaque ids |
| §26 | Audit logging | ✅ | `audit/log.test.ts` (19), `audit/wiring.test.ts` (4) | Wired into every privileged action; secrets redacted; failed login names no business |
| §27 | Error handling | ✅ | `security-invariants.test.ts`, `api.test.ts` | Closed taxonomy; no SQL/stack/driver detail in any body; `202` never presented as failure |
| §28 | Observability | ⚠️ | `hardening.test.ts` (6) | `api_logs` access log + structured internal-error hook + readiness. **No metrics/tracing exporter** (ops concern) |
| §29 | Testing throughout | ✅ | 986 passing across 51 files | Every phase shipped with its tests |
| §30 | Failure testing | ✅ | `e2e-failure-modes.test.ts` (23), `idempotency.test.ts` (31) | Duplicate events, declines, indeterminate, under/overpay, currency mismatch, unauthenticated, malformed, rollback |
| §31 | Documentation | ✅ | `docs/payment-collection/*` (5 documents) | Architecture, handoff, external dependencies, implementation status, this audit |
| §32 | No placeholders / no fake data | ✅ | `blocked-by-provider.test.ts` (11 + 9 blocked) | 17 blocked tests written out in full and reported by name; none fakes a provider response |
| §33 | Credential handling | ✅ | `secrets.test.ts` (30), `flutterwave.test.ts` (23), `security-invariants` | AES-256-GCM with context binding; key/environment assertion; no literal credential in the tree |
| §34 | Phase order | ✅ | phase ledger in `IMPLEMENTATION-STATUS.md` | Security/testing applied continuously as well as at the 14/15 gates — recorded as a deliberate deviation |
| §35 | Per-phase checklist | ✅ | `IMPLEMENTATION-STATUS.md` — a checklist per phase 1–16 | Each with requirement → implementation → test → result |

---

## 2. The end-to-end financial flow, and what proves it

The chain the prompt asked to be proven, and the assertion for each link
(`e2e-financial-flow.test.ts`, `e2e-failure-modes.test.ts`, `e2e-reconciliation-settlement.test.ts`):

| Link | Proven by |
|---|---|
| Customer payment → payment record | `POST /v1/payments` → 201; payer quoted **fee-inclusive** ₦5,102 against a ₦5,000 request, and the two are asserted different |
| → provider interaction | account issued through the `CollectionProvider` interface; `virtual_accounts` row written with the quoted expected amount |
| → verification | inbound webhook is **never** trusted for value; `verifyCollectionByProviderId` is the only authority; transition evidence recorded as `provider_verified` |
| → merchant credit | `transactions.status = successful`, `payments.status = succeeded`, gross = **actually collected**, net = payable, provider fee = **provider-reported** |
| → double-entry ledger | exactly `Dr provider_clearing 503200` / `Cr merchant_payable 503200`; debits = credits; single currency |
| → balance | `GET /v1/balance` = 503200, and asserted **equal to an independent SQL sum** of the payable account |
| → webhook | `payment.succeeded` event + `pending` delivery enqueued **in the credit transaction**; payload provider-neutral |
| → audit log | `payment.created` audit row for the payment's public id |
| → reconciliation / settlement | clean match opens no discrepancy; mismatch/missing/reversed each queue an item **without moving money**; settlement posts `settled_cash`/`provider_fee_expense` and leaves the payable **unchanged** |

### Consistency invariants asserted after every provoked failure

1. No unbalanced ledger group exists anywhere in the database (and the sweep is proven non-vacuous).
2. No ledger group mixes currencies.
3. No merchant payable is negative.
4. No `successful` transaction exists without a balanced collection posting.
5. An unbalanced posting is refused **at COMMIT by the database**, in the database's own words.

---

## 3. Blocked dependencies — 17 tests, 8 blockers

None was removed, weakened or faked. Each body is written out and type-checked, so unblocking
one means deleting a wrapper.

| Blocker | Tests | What cannot be verified |
|---|---|---|
| `FLW-CRED` | 5 | Sandbox credentials: create a real virtual account; verify a real collection; pull a real transaction listing (×2); a real key reaching the API |
| `FLW-SETTLEMENT-APPROVAL` | 3 | A real settlement report, and whether it discloses membership |
| `FLW-MERCHANT-STRUCTURE` | 2 | Which v3 subaccount product is the platform model; provisioning against it |
| `FLW-EGRESS-IP` | 2 | A payout that actually leaves our network from a whitelisted address |
| `FLW-LIMITS-FEES` | 2 | The exact fee/VAT on a collection and payout; whether the settled fee equals the collection fee |
| `FLW-METHODS` | 1 | Which payment methods are enabled for our account |
| `FLW-WEBHOOK-SIG` | 1 | Authenticating a real inbound delivery (the signature scheme) |
| `FLW-VA-SPLIT` | 1 | Whether a virtual-account inflow can be split to a collection subaccount |

Every id has documented unblock steps in `EXTERNAL-DEPENDENCIES.md` — asserted by a test, so a
parked blocker cannot go undocumented.

---

## 4. Limitations (documented, not blockers)

| Limitation | Impact | Status |
|---|---|---|
| `OPS-RATE-LIMIT-STORE` — both limiters are in-memory, per process | Across N instances the effective ceiling is N × max | Interim; `RateLimiter` is the swap point for a shared store |
| `WEBHOOK-EGRESS-SSRF` — literal-address check, not DNS-rebinding-proof | A hostname resolving to a private address only at send time is not caught | `WebhookTransport` is the seam for a resolving transport or egress proxy |
| No metrics/tracing exporter (§28) | Access log + structured errors + readiness exist; dashboards do not | Ops concern; no code seam missing |
| `api_logs` retention | Rows accrue without a pruning policy | Operational decision (`DATA_RETENTION_POLICIES`) |
| Money module duplicated with `api-server` | Two minor-unit implementations | Convergence deferred by owner instruction until PR #191 merges |
| `creditCollection` uses wall-clock `new Date()` | The credit path is not clock-injectable, which is what made a dispatcher test time-dependent | Recorded; a `now` option on `createPaymentStore` is the fix when next touched |

---

## 5. Gaps — built vs not built

**Not built, and honestly outstanding:**

| Gap | Why it is a gap, not a defect |
|---|---|
| `collect-checkout` app | The checkout **API** is complete and proven; the React deployable is not built |
| `collect-admin` app | Platform-admin surface, including the currency/capability mutation UI |
| Refunds API (`refunds:*`) | Tables and lifecycle states exist since Phase 2; no service or route |
| Payouts API (`payouts:*`) | Tables exist; also gated on `FLW-EGRESS-IP` |
| Disputes/chargebacks API | Tables exist; no service or route |
| Team management (`team:*`) | Tables + invite schema exist; no route |
| KYB submission (`kyb:*`) | Requirement catalogue + readiness logic exist (`liveReadiness.test.ts`, 19); no upload/submit route |
| `api_logs` read route (`api_logs:read`) | The log is now written; no merchant-facing read |
| Bank-details change (`bank_details:write`), `business:delete` | Permissions defined; no routes |
| Create-payment-from-link (public mutation) | Deferred pending a per-link reservation design; not shipped with weaker double-submit protection |
| Scheduled reconciliation worker | The run function is proven; the scheduler belongs with ops |

Seven permissions (`refunds`, `payouts`, `team`, `kyb`, `api_logs`, `bank_details`, `business`)
currently have **no route** — verified by inspection. That is a deliberate scope boundary, and
the RBAC matrix already covers them so adding a route needs no authorization redesign.

---

## 6. Defects found by Phase 15

Both were found *because* the end-to-end suite asserted the money, the ledger and the merchant's
view together rather than layer by layer.

### D1 — the transaction recorded the requested amount, not the collected amount (production, material)

`creditCollection` set the provider fee but never `gross_amount_minor`, `net_amount_minor` or
`platform_fee_minor`. The transaction therefore kept the payment's **face** amount (₦5,000) while
the payer had actually sent the provider-quoted **fee-inclusive** amount (₦5,102) and the ledger
had credited ₦5,032.

Three consequences, one of them merchant-visible:

1. **Reconciliation reported a false `amount_mismatch` for every fee-inclusive collection**, because
   `loadLocalRecords` reads `gross_amount_minor`. The discrepancy queue would have filled with
   noise on day one and hidden real mismatches.
2. **`GET /v1/transactions` returned `netAmount: 0` for every successful transaction**, so the
   merchant dashboard showed ₦0.00 net on money it had actually received.
3. `platform_fee_minor` stayed zero — harmless only while no fee rule exists, wrong the moment one does.

**Fix.** `creditCollection` now resolves the provider name by read, runs `postCollectionCredit`
**first**, and writes one update carrying `gross = verified.amount` plus the platform fee and
payable **taken from the posting result** — so the transaction row and the ledger are computed from
one source and cannot drift. Status triggers fire `ON UPDATE OF status`, so the reordering does not
affect transition evidence.

**Guard.** `e2e-financial-flow.test.ts` asserts gross, net, platform fee, the arithmetic identity
`gross − providerFee − platformFee = net`, and the merchant-visible `netAmount`. The guard was
verified to **fail** with the fix removed and pass with it restored.

### D2 — a test that failed every afternoon (test-only, latent)

`webhooks/dispatcher.test.ts` dispatched at a hardcoded `2026-08-18T12:05:00Z`, while deliveries
are enqueued with the real wall clock inside the credit transaction. The dispatcher only selects
rows whose `next_retry_at <= now`, so from 12:05 UTC onwards **all seven dispatch assertions failed
every day** — passing in the morning and failing after lunch, which is the worst kind of flake
because it looks like a real regression. It was observed passing at 11:58 and failing at 12:08 in
the same session.

**Fix.** A single derived clock, `dispatchNow = () => new Date(Date.now() + 5 * 60_000)`, replacing
all seven hardcoded instants, with the reason recorded in the file. Verified no other test file
uses a hardcoded injected clock. The underlying testability weakness — the credit path's
non-injectable clock — is recorded as a limitation above.

---

## 7. What this audit does not claim

- **No live provider behaviour is verified.** Everything provider-facing is exercised through the
  `CollectionProvider` interface with a double returning only figures a provider genuinely reports.
  The 17 blocked tests are exactly the boundary of what remains unverified.
- **No load or performance characteristics are established.** No load test was run.
- **No production deployment is validated.** `DB-ROLES` provisioning, egress, secrets and domains
  are documented runbooks, not exercised infrastructure.
- **The frontend is verified functionally and by token arithmetic, not visually.** At the time of this
  audit the merchant dashboard had 41 tests covering the API client, money formatting, session gating
  and the reference manifest. The subsequent Enterprise UI/UX phase raised the frontend total to 178
  and added measured WCAG contrast assertions (`DESIGN-SYSTEM.md` §5) — but there is still **no visual
  regression baseline and no run in a real browser or on a real device**. Layout is verified by
  construction and review, not by rendering.

### Update after the Enterprise UI/UX phase

Two audit rows above have moved, and one gap has partly closed:

| Requirement | Then | Now |
|---|---|---|
| §21 Checkout | ⚠️ API complete, app not built | ✅ `collect-checkout` built — read-only by construction, displays the fee-inclusive transfer amount |
| §23 Merchant dashboard | ✅ functional | ✅ rebuilt on the design system, with designed loading/empty/error states throughout |
| §25 Security (frontend) | — | Admin console carries no login form, because there is no platform-staff actor to authenticate against |
| §28 Observability | ⚠️ no exporter | unchanged |

**The `collect-admin` gap has changed shape rather than closed.** The app now exists and is
design-complete, but every one of its seven surfaces is blocked on a platform-admin API — a
platform-staff actor kind, service-scoped cross-tenant reads, and currency/capability mutation. Those
are named per surface in `collect-admin/src/lib/surfaces.ts` and enforced by its tests. The seven
route-less permissions in §5 above are unchanged.

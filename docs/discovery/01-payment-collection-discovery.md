# PulsePay Payment Collection & Banking API Platform
## Technical Discovery Report

**Status:** Steps 1–2 complete (Audit, Provider Research). **No implementation code written.**
**Date:** 2026-08-13
**Next gate:** Step 3 (Target Architecture Design) — blocked pending decisions in §19.

> ## ⚠️ PARKED — read this first
>
> **This is a dated snapshot, not a description of the codebase as it stands.** It was
> written on 2026-08-13 and merged on 2026-08-28 to stop the research being lost; it has
> deliberately **not** been updated, because rewriting an audit destroys the thing that
> makes it useful — a record of what was true when the decisions were framed.
>
> So treat every count, file size and "there is no X" statement as *true on 2026-08-13*
> and verify against the code before relying on it. Two weeks of work has landed since,
> including KYC upgrade reconciliation, account-number uniqueness enforced in Postgres,
> three rounds of performance work and a local verification gate.
>
> **Nothing here is in progress.** It describes a *possible second product* — merchant
> payment collection and a public banking API — which is a different thing from the
> consumer app that exists today. No code from it has been written.
>
> **§19 items 1–6 have since been ANSWERED.** Do not re-litigate them from this file —
> the decisions received, and the design built on them, are recorded at the top of
> `02-architecture-schema-auth-design.md`. §19 is preserved here as the record of what
> was asked, not as an open question.
>
> **What is actually outstanding** is in doc 02: approval of that design, Flutterwave v4
> test credentials, and one genuine provider blocker — v4 has **no documented subaccount
> or split-payment support**, which is the mechanism decision 2 depends on. That is a
> question for Flutterwave, not a decision for us.
>
> This is here so the research is on `main` and findable, rather than sitting in an open
> pull request nobody reads.

> Produced per the Master Implementation Prompt §35. Per §36, where official current provider
> documentation conflicts with assumptions, the documentation wins. Everything below is either
> read directly from this repository or cited from official provider/regulator sources.
> Content from external sources is paraphrased; links are inline.

---

## 1. Existing PulsePay architecture

pnpm monorepo. Workspaces: `artifacts/*`, `lib/*`, `lib/integrations/*`, `scripts`.

| Package | Role | Size |
|---|---|---|
| `@workspace/api-server` | Express backend (the only backend) | 90 files, ~25,057 lines |
| `@workspace/pulsepay-web` | React 19 + Vite + wouter SPA | 118 files |
| `@workspace/pulsepay-mobile` | Mobile client | — |
| `@workspace/db` | Drizzle schema, single Postgres DB | 776 schema lines, 37 tables |
| `@workspace/api-spec`, `api-zod`, `api-client-react` | Shared contracts | — |

**Runtime:** single Express process on Railway (`nixpacks.toml`, nodejs_22) serving both the API and
the built SPA from `dist/public`. Vercel additionally hosts the frontend. Postgres via
`DATABASE_URL` / `PRIMARY_DATABASE_URL`. 55 distinct env vars are read by the backend.

**API conventions:** all routes are `/api/<area>/...` — `/api/admin` (86 routes), `/api/kyc`,
`/api/transfers`, `/api/auth`, `/api/webhooks`, `/api/diag`, etc. **There is no versioned route
namespace anywhere** (`/v1/...` count: 0). A public developer API will therefore introduce a new
convention rather than extend one.

**Auth:** one `users` table (`lib/db/src/schema/models/auth.ts:14-94`), express-session cookie
sessions in a `sessions` table, bcrypt cost 12 (`localAuth.ts:91`). Roles are five booleans on the
user row (`isAdmin`, `isSuperAdmin`, `isFinanceAdmin`, `isSupportAdmin`, `isCardAdmin`).
**There is no non-cookie authentication mechanism of any kind** — no API keys, no bearer tokens for
third parties, no HMAC request signing. Admin cross-origin access uses a short-lived signed token
(`admin-token.ts`) but that is an internal staff mechanism, not a public API credential.

**Provider abstraction that already exists and is worth reusing:**
`payment/types/IPaymentProvider.ts` (235 lines), `payment/PaymentService.ts` (488),
`payment/types/dtos.ts` (328), with adapters `PsbAdapter.ts` (607), `the previous card adapter.ts` (511),
`FlutterwaveAdapter.ts` (261). This is the correct seam for new collection operations.

**Consumer coupling that constrains design (see §15):**
- `wallets.userId` is `NOT NULL UNIQUE REFERENCES users.id` — one wallet per user, DB-enforced.
- `transactions` has no merchant, customer, fee, split or settlement dimension.
- `localAuth.ts:167` unconditionally creates a consumer NGN wallet on OTP verification.
- ~11 child tables `NOT NULL` reference `users.id` or `wallets.id`.

---

## 2. Existing Flutterwave integration

`artifacts/api-server/src/flutterwave.ts` (517 lines). Its header states a deliberately narrow
authorised scope: **(a) wallet funding by card, (b) bill payments.** Explicitly declared out of
scope and owned by 9PSB: virtual accounts/NUBAN, BVN/NIN identity, outbound transfers, statements.
Virtual cards belong to the issuer. The module also documents that it never mutates a wallet.

Implemented today:

| Capability | Location | Endpoint |
|---|---|---|
| Hosted checkout initiation | `flutterwave.ts:214` | `POST /v3/payments` |
| Verify by transaction id | `:304` | `GET /v3/transactions/:id/verify` |
| Verify by merchant reference | `:313` | `GET /v3/transactions/verify_by_reference` |
| Webhook signature verification | `:333` | `verif-hash` header vs `FLW_SECRET_HASH` |
| Webhook event parsing | `:359` | — |
| Bill categories / validate / vend / status | `:397, :406, :463, :492` | `/v3/bill-*` |
| Exact-kobo helpers | `:165, :174` | delegates to `money.ts` |

`FlutterwaveAdapter` implements only 4 real methods (`initializeCardPayment`, `verifyCardPayment`,
`processWebhook`, `checkProviderHealth`); everything else — including `disburseFunds` — is an
unsupported-operation stub (`FlutterwaveAdapter.ts:176+`).

**Not implemented (verified by grep for `/v3/(refunds|settlements|subaccounts|payment-plans|transfers|beneficiaries)`: zero matches):**
refunds, settlements, subaccounts, payment plans, transfers/payouts, customer objects, balances.

---

## 3. Current Flutterwave sandbox flow (as used by this repo)

There is **no separate sandbox base URL** in the current code. `FLW_BASE_URL` defaults to
`https://api.flutterwave.com` and "test mode" is expressed purely by using a `FLWSECK_TEST-…`
secret key. `flutterwaveIsLive` (`flutterwave.ts:56`) infers liveness from the key prefix.

That is the v3 model. It is **not** how v4 works (see §8), and it does not satisfy prompt §4
(explicit environment configuration, never infer production from missing configuration).

---

## 4. Current Flutterwave production onboarding flow

Not represented in code at all. The repo has a single global credential pair
(`FLW_SECRET_KEY`, `FLW_SECRET_HASH`) belonging to PulsePay as the merchant of record. There is no
concept of onboarding a third-party business, no KYB, and no per-merchant credentials.

Per the official [Environments](https://developer.flutterwave.com/docs/environments) page,
production credentials are retrieved from the Flutterwave dashboard under Settings → API Keys, and
merchants still on v3 (fields: Public Key, Private Key, Encryption Key) must click a
*Switch to v4 live API keys* control to obtain v4 credentials. **This is a human dashboard action
that has not yet been performed for this account, as far as the repository can show.**

---

## 5. Current supported payment methods

Exactly one, and it is hard-coded: `payment_options: "card"` in `initCardFunding`
(`flutterwave.ts:214-241`), NGN only, with the checkout title fixed to
`"PulsePay Wallet Funding"`. No bank transfer, no USSD, no virtual account collection.

---

## 6. Current webhook mechanism

**Inbound only (provider → PulsePay).** There is no outbound webhook delivery to any third party.

Architecture is provider-agnostic and genuinely reusable:
`webhooks/InboundWebhookProvider.ts` (interface: `authenticate` / `parse` / `confirm` / `ack`),
`webhooks/handleInboundWebhook.ts` (~526 lines — the single money pipeline),
`webhooks/registry.ts`, plus `PsbInboundWebhook.ts` and `FlutterwaveInboundWebhook.ts`.
Route: `POST /api/webhooks/:provider`.

Idempotency and durability already exist:
- `webhook_logs` with a unique index on `(provider, event_ref)` — the duplicate guard.
- `webhook_queue` with a retry worker.
- Ack-fast-then-confirm-async ordering.

Flutterwave inbound auth is the `verif-hash` header compared against `FLW_SECRET_HASH`
(`flutterwave.ts:333`).

---

## 7. Current transaction verification mechanism

Correct zero-trust shape already: a webhook is never trusted for value. `handleInboundWebhook.ts`
calls the provider's own verify endpoint, then compares the settled amount in **integer kobo**
(`toKobo(a) !== toKobo(b)`) before crediting, under a row lock, exactly once. For 9PSB the
equivalent is `notification_requery`.

This pattern is the single most reusable asset for the new product and should be extended, not
rewritten.

---

## 8. Current Flutterwave API version — and why this is the report's most important finding

**This repository is on v3.** Every call is `/v3/...` and authentication is a static
`Authorization: Bearer FLWSECK…` secret key.

Per the official [Authentication](https://developer.flutterwave.com/docs/authentication) and
[Environments](https://developer.flutterwave.com/docs/environments) pages, **v4 is a different
integration in three fundamental ways:**

| | v3 (current code) | v4 (official current) |
|---|---|---|
| Auth | static secret key as bearer | **OAuth 2.0 `client_credentials`** — POST `client_id`/`client_secret` to `https://idp.flutterwave.com/realms/flutterwave/protocol/openid-connect/token`, receive `access_token` |
| Token lifetime | n/a | **`expires_in: 600` (10 minutes)**; docs recommend refreshing ≥60s before expiry |
| Base URL | `https://api.flutterwave.com` | sandbox `https://developersandbox-api.flutterwave.com`, production `https://f4bexperience.flutterwave.com` |
| Payment model | one-shot `POST /v3/payments` | resource-oriented: create `customer` → create `payment_method` → create `charge`; or a *payment orchestrator* call that does it in one request |
| Idempotency | not offered | **native idempotency key header** on charge creation (12–255 chars) |
| Test scenarios | none | **native scenario-key header** to simulate specific behaviours (1–1000 chars) |

Two things follow directly:

1. **v4's native idempotency key and scenario key satisfy prompt §25 and §21 without inventing
   anything.** §21 says "do not invent test response codes"; v4 provides an official mechanism, so
   the Sandbox Test Center should drive that header rather than fabricate scenarios.
2. **v4 has a real sandbox host.** That satisfies §4's "never infer production from missing
   configuration" properly, which the v3 key-prefix heuristic cannot.

I could not find an official v3 sunset date. v3 remains documented and the dashboard still issues v3
keys, so v3 is not dead — but v4 is what the current documentation presents for new integrations,
and it is the only version with sandbox-host separation, idempotency and scenario testing.
**Recommendation: build the new collection product on v4, and leave the existing consumer
v3 integration untouched** (prompt §33). This is a decision for you to confirm — see §19.

> ⚠️ Documentation defect noted: the `config.js` example on the Environments page assigns the
> **sandbox** URL when `isProd` is true and the production URL when false — the two are inverted.
> We will not copy that example. Flagged so nobody "fixes" our config to match it.

---

## 9. Current NIP architecture in this repository

There is **no NIBSS/NIP integration.** There is no NIBSS client, no IPSec/VPN configuration, no
certificate handling, no NIP message construction.

What exists instead is **9PSB WAAS** (`psb-waas.ts`, 868 lines; `psb-transfers.ts`, 140 lines),
which already provides the NIP-equivalent capabilities *indirectly*:

| Capability the prompt lists under NIP | Status via 9PSB today |
|---|---|
| Name enquiry | ✅ implemented (bank list + account name enquiry) |
| Funds transfer / direct credit | ✅ implemented (`wallet_other_banks` disbursement) |
| Transaction status query | ✅ implemented (TSQ) |
| Balance enquiry | ✅ implemented (wallet enquiry) |
| Direct debit | ❌ not implemented |

So the "banking engine" the prompt asks for is substantially **already built**, sitting behind
9PSB rather than behind a direct NIBSS connection.

---

## 10. NIP participant requirements — PulsePay cannot connect directly

This is a regulatory finding, not a technical one, and it determines the architecture.

- NIP participation requires being a licensed institution with settlement access at the CBN.
  Fintech licence categories — PSSPs, microfinance banks, mobile money operators — **do not have a
  direct CBN settlement connection and must use a settlement bank**, which sets a settlement limit
  based on its own risk appetite
  ([Techpoint Africa](https://techpoint.africa/insight/a-fatal-error-by-nibss-worsened-flutterwaves-%E2%82%A621-billion-glitch/)).
- In December 2023 NIBSS directed banks to remove non-deposit-taking financial institutions from
  their NIP funds-transfer channels; institutions holding super-agent, switching or PSSP licences
  were delisted ([summary](https://medium.com/@abiole/unpacking-the-nibss-circular-708f243fe5b5)).
  **A PSSP licence alone therefore does not place you on the NIP beneficiary list.**
- NIBSS connectivity is not a public-internet REST API. It is reached over an IPSec VPN with
  certificate-based trust ([field write-up](https://twenty4.hashnode.dev/the-tunnel-that-wasn-t)).
  Request auth in NIBSS-style APIs uses `ClientId` + `Nonce` + `Signature` headers signed with a
  client key ([reference client](https://github.com/cowriesys/nibss)).

**Conclusion:** PulsePay cannot become a direct NIP participant on its own. Per prompt §16 —
"if direct NIP participation is not available, implement the architecture as a provider/partner
adapter" — the correct design is a `BankingProvider` interface whose **first implementation is
9PSB** (already a licensed Payment Service Bank and existing NIBSS participant, and already
integrated here), with a documented seam for a future direct or sponsored connection.

**We will not fabricate direct NIP access.** This satisfies §2.K/§16 rather than working around it.

---

## 11. NIP sandbox / testing requirements

Not applicable until a participant relationship exists. Testing for the banking engine will run
against **9PSB's sandbox**, which is already wired and currently authenticating successfully
(`/api/diag/psb` reports `waasAuthOk: true`, `vasAuthOk: true`).

A direct NIBSS test environment would additionally require: NIBSS onboarding, a VPN tunnel with
allow-listed peers, issued certificates, a `ClientId`/`ClientKey` pair, and NIBSS certification
sign-off. None of these are obtainable from inside this repository.

---

## 12. Required credentials & certificates

| Purpose | Item | Have it? |
|---|---|---|
| FLW v4 sandbox | `FLW_CLIENT_ID`, `FLW_CLIENT_SECRET` (test) | ❌ **blocker** |
| FLW v4 production | `FLW_CLIENT_ID`, `FLW_CLIENT_SECRET` (live) | ❌ not needed yet (§31) |
| FLW inbound webhooks | secret hash / signature secret for v4 | ❌ needs confirmation |
| FLW payouts | IP whitelisting on the Flutterwave account | ❌ if payouts are in scope |
| FLW v3 (consumer, existing) | `FLW_SECRET_KEY`, `FLW_SECRET_HASH` | ✅ live and working |
| 9PSB WAAS | client id/secret/username/password | ✅ authenticating |
| 9PSB VAS | api key/secret | ✅ authenticating |
| 9PSB VAS debit account | `PSB_VAS_DEBIT_ACCOUNT` | ❌ outstanding (pre-existing blocker) |
| NIBSS direct | ClientId, ClientKey, certificates, VPN | ❌ requires participant status |

Per the official Authentication page, the v4 sandbox and production credentials are **different
pairs**, and the same OAuth flow applies to both — so `APP_ENV` must select the pair, never infer it.

---

## 13. Required external approvals

1. **Flutterwave v4 credentials** — dashboard action (Settings → API Keys → *Switch to v4*).
2. **Flutterwave account eligibility per payment method.** §14 of the prompt is explicit: do not
   implement a method merely because it is documented. Card, Pay With Bank Transfer (virtual account
   linked to the settlement wallet), USSD and others must each be confirmed as enabled for this
   account and available in sandbox.
3. **Collect-on-behalf-of model — unresolved and important.** Split payments and subaccounts are
   documented under Flutterwave **v2/v3** docs
   ([split payments](https://flutterwavedoc.readme.io/v3.0/docs/split-payments)). I did **not** find
   authoritative **v4** subaccount/split documentation. Whether v4 supports subaccounts determines
   whether merchant money can be split at the provider or must be held by PulsePay and settled
   internally — a materially different regulatory and ledger design. Must be confirmed with
   Flutterwave.
4. **CBN licensing.** A PSSP licence authorises operating a payment gateway and
   *"merchant service aggregation and collections services"*
   ([Legal500 summary](https://www.legal500.com/developments/thought-leadership/how-to-obtain-a-payment-solution-service-providers-licence-in-nigeria-2/)),
   which is precisely this product. Onboarding third-party merchants and receiving their customers'
   funds is a regulated activity. **This requires your legal/compliance confirmation before
   production**, independent of anything in the code. Building and sandbox-testing the platform is
   not affected.
5. **Settlement bank relationship** if any NIP-adjacent capability is ever taken direct.

---

## 14. Proposed system architecture

Independent product, sharing the monorepo and the domain, isolated from the consumer app (§17, §33).

```
                    ┌──────────────────────────────────────┐
                    │  pulsepay.com.ng   (consumer, EXISTING — untouched)
                    └──────────────────────────────────────┘

  business.pulsepay.com.ng          api.pulsepay.com.ng
  (merchant dashboard, web)         (public developer API, versioned /v1)
            │                                  │
            └───────────────┬──────────────────┘
                            ▼
                 ┌─────────────────────┐
                 │   @workspace/collect-api        NEW backend
                 │  ┌───────────────────────────┐  │
                 │  │ API gateway               │  key auth, scopes,
                 │  │                           │  rate limit, idempotency
                 │  ├───────────────────────────┤
                 │  │ Collection core           │  charges, refunds,
                 │  │  + merchant ledger        │  settlements, payment links
                 │  ├───────────────────────────┤
                 │  │ Banking core              │  name enquiry, transfer,
                 │  │                           │  TSQ, balance
                 │  ├───────────────────────────┤
                 │  │ Webhook engine            │  inbound + OUTBOUND to merchants
                 │  └───────────────────────────┘
                 └─────────┬──────────────┬──────────────┘
                           ▼              ▼
              CollectionProvider    BankingProvider
                  (interface)          (interface)
                       │                   │
                 FlutterwaveV4          9PSB  ◄── licensed participant
                  (sandbox first)    (+ future sponsored/direct seam)
```

Deliberate choices:

- **New backend package `@workspace/collect-api`**, not routes bolted into the 25k-line
  `api-server`. Satisfies §17/§33 isolation, and keeps the consumer app's blast radius at zero.
- **New `CollectionProvider` interface** rather than reusing `IPaymentProvider`, which is shaped
  around consumer wallet funding and virtual cards. Same *philosophy*, different contract.
- **Reuse, by extracting to `lib/`:** the inbound webhook pipeline shape, the `money.ts` exact-kobo
  module, the locked-transaction/balance-guard pattern, and the readiness/diagnostics approach.
- **`api.pulsepay.com.ng/v1/...`** — the public API gets versioning from day one, since the existing
  `/api/...` convention has none and merchant integrations cannot be broken later.
- **Separate schema namespace** (Postgres schema `collect`) in the same database: strong logical
  isolation and no cross-product foreign keys, without operating a second database. To be confirmed
  in §19.

## 15. Proposed database changes

**No changes to any existing consumer table.** Additive only, in a separate namespace.

| Table | Purpose | Notes |
|---|---|---|
| `businesses` | merchant/organisation entity | onboarding state machine, KYB fields |
| `business_users` | membership + role | Owner/Admin/Developer/Finance/Support/Viewer (§11) |
| `api_keys` | credentials | **hash only**, never plaintext; environment-scoped; scopes; rotation + revocation |
| `customers` | merchant's end customers | scoped to `business_id` |
| `payments` | intent/charge | `environment` NOT NULL, unique `(business_id, reference)` |
| `payment_attempts` | per-attempt provider calls | preserves history; payments stay immutable |
| `provider_transactions` | provider-side refs | reconciliation spine |
| `refunds` | refunds | only if provider-supported |
| `settlements` | settlement records | gross / fees / net / currency / status |
| `payment_links` | hosted links | scoped, revocable |
| `webhook_endpoints` | merchant URLs | per-endpoint signing secret |
| `webhook_events` | canonical event | provider event id, dedupe key |
| `webhook_deliveries` | attempts | status, retry count, next retry, response |
| `ledger_entries` | **double-entry** merchant money | exact kobo, immutable, append-only |
| `idempotency_keys` | API-layer replay protection | key + request fingerprint + stored response |
| `api_logs` | request logs | masked; no PAN/CVV/secrets (§22) |
| `audit_logs` | who did what | admin + merchant actions |

Every money column uses `NUMERIC` with wider precision than the consumer tables' `(10,2)`, which
caps a single row at ₦99,999,999.99 — plausibly too small for merchant aggregates. All JavaScript
arithmetic goes through the existing exact-kobo `money.ts`.

Every table carrying money or events gets `environment` (`sandbox` | `production`) as a **NOT NULL**
column, enforced in every query path, satisfying §6 and §13 isolation.

## 16. Security architecture

Built per-feature, not bolted on (§23).

- **API keys:** random secret, stored as a hash, displayed once. Public/test vs secret/live
  separation. Scopes. Rotation with overlap. Instant revocation. Never logged, never in error
  messages, never sent to the browser.
- **Request auth:** bearer secret key over HTTPS; optional HMAC request signing for higher-risk
  operations. Per-key rate limits.
- **Tenant isolation:** every query filtered by `business_id` at the data-access layer, plus
  automated cross-tenant tests (§30) that attempt to read another business's payment by id.
- **Idempotency:** required on all money-creating endpoints; key + request fingerprint, so a
  replay with a *different* body is rejected rather than silently returning the wrong result.
  Provider-level idempotency additionally uses v4's native idempotency header.
- **Webhooks in:** signature verification, dedupe on provider event id, ack-then-verify.
- **Webhooks out:** per-endpoint signing secret, timestamped signature to prevent replay,
  exponential-backoff retries, dead-letter, manual replay from the dashboard.
- **Financial safety (§24):** amount, status, ownership and settlement are server-authoritative
  only. A customer landing on a success URL never marks a payment successful.
- **Data:** no PAN/CVV stored — card data goes to the provider, and v4 requires encrypting only the
  card fields rather than the whole payload. PII minimised; sensitive values masked in logs.
- **Environment guard:** a hard assertion that a sandbox key can never reach a production base URL
  and vice-versa, failing closed.

Two lessons from this session are carried in deliberately: **security gates must fail closed**
(a `NODE_ENV` value of `"production "` with a trailing space silently disabled CORS, cookie `Secure`
and HSTS), and **a cancelled deploy leaves old code serving** (so the running commit is reported by
the diagnostics endpoint).

## 17. Deployment architecture

- Separate Railway service for `collect-api`, its own env-var set, sharing the Postgres instance
  (separate schema). Independent deploys — the consumer app is unaffected by collection releases.
- `APP_ENV` ∈ `development` | `sandbox` | `production`, **explicit, never inferred** (§4).
  Startup validation refuses to boot on a missing or ambiguous value.
- Separate credential pairs per environment; a sandbox deployment cannot hold production secrets.
- Dashboard shows a persistent **SANDBOX MODE** banner driven by the server-reported environment,
  not a client flag.
- Health + readiness endpoints reporting environment, provider auth status, running commit, and
  webhook/queue health (§29).

## 18. Risks & blockers

| # | Item | Severity | Blocks |
|---|---|---|---|
| 1 | No Flutterwave **v4** `client_id`/`client_secret` (test) | 🔴 Blocker | Steps 7–9, 16 |
| 2 | v4 subaccount/split support for collect-on-behalf-of **unverified** | 🔴 Design-blocking | Steps 3–4 |
| 3 | CBN/PSSP licensing position for third-party collection | 🔴 Production blocker | Step 21 only |
| 4 | Which payment methods are enabled on the account | 🟡 | Step 8 scope |
| 5 | Direct NIP unavailable; must go via licensed partner | 🟡 Documented, designed around | — |
| 6 | v3 → v4 for the *consumer* app (should stay v3 for now) | 🟢 Out of scope by §33 | — |
| 7 | `PSB_VAS_DEBIT_ACCOUNT` still unset (pre-existing) | 🟡 | consumer bills only |
| 8 | `Admin.tsx` is 5,094 lines, single component | 🟢 | mitigated by separate components |
| 9 | Consumer `wallets`/`transactions` unusable for merchant money | 🟢 Resolved by §15 | — |

## 19. Items requiring human / provider action

**Needed before Step 3 (design) can be finalised — decisions only you can make:**

1. **Flutterwave API version for the new product.** Recommend **v4** (sandbox host separation,
   native idempotency, native test scenarios). Confirm, and confirm the consumer app stays on v3.
2. **Collect-on-behalf-of model.** Either (a) Flutterwave subaccounts settle each merchant directly
   — needs v4 support confirmed with Flutterwave; or (b) PulsePay collects into its own account and
   settles merchants from an internal ledger — heavier regulatory posture, more control. This is the
   single biggest fork in the schema.
3. **Settlement rails for paying merchants out.** Flutterwave v4 Transfers (requires IP whitelisting
   and a funded balance) or the existing, proven 9PSB disbursement rails.
4. **Merchant identity.** Recommend a separate `businesses` + `business_users` model rather than
   flags on the consumer `users` table, because businesses have teams and `users` carries ~97
   consumer-only columns.
5. **Admin surface.** Your earlier instruction was that both products share one admin. Reading that
   together with §17, my interpretation is: the **internal staff admin** gains Merchants /
   Collections / Settlements sections, while the **merchant-facing dashboard is a separate app**.
   Confirm.
6. **Database isolation.** Separate Postgres *schema* in the same instance (recommended) vs a
   wholly separate database.

**Needed from providers / third parties:**

7. Flutterwave v4 test credentials (dashboard: Settings → API Keys → *Switch to v4*).
8. Written confirmation from Flutterwave of: enabled payment methods, v4 subaccount/split support,
   settlement cycle and reporting, refund support, and the v4 webhook signature scheme.
9. Legal/compliance position on CBN licensing for third-party merchant collection.
10. If any NIP capability is to be taken beyond 9PSB: a sponsor/settlement bank relationship.

---

## Recommended sequencing

Items 1–6 unblock Step 3 and Step 4, which need no provider credentials. Item 7 gates Steps 7–9
and 16. So the efficient path is: **answer 1–6 → I complete Steps 3–5 (architecture, schema, auth
design) → you obtain v4 credentials in parallel → Steps 6–21 proceed.**

Per §3 and §35, no implementation code has been written and none will be until this report is
approved.

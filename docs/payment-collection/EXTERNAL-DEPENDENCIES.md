# PulsePay Payment Collection — External Dependencies

Every item here is something **PulsePay cannot resolve from inside this repository**. Each has a
stable blocker ID used in code comments (`TODO(BLOCKED-<id>)`), in test tags (`BLOCKED:<id>`), and in
`IMPLEMENTATION-STATUS.md`.

**Governing rule:** we build the correct architecture and interfaces around each dependency. We never
fake provider behaviour, invent credentials, guess limits/fees/settlement rules, or synthesise a
successful provider response. Unconfirmed values are configuration with **no default**, and the system
**fails closed** with a named error identifying the missing variable.

**Last updated:** Phase 1.

---

## Status legend

| Symbol | Meaning |
|---|---|
| 🔴 | Blocks a whole capability from functioning end-to-end |
| 🟠 | Blocks confirmation/verification, but the code can be written correctly now |
| 🟡 | Configuration value needed before production; safe default impossible |
| ✅ | Resolved |

---

## Register

### 🔴 `FLW-CRED` — Flutterwave API credentials

| | |
|---|---|
| **What is missing** | Test and live Flutterwave credentials for the Collect integration. |
| **Why blocked** | Not obtainable from the repository. Dashboard action by an account owner. |
| **Env vars** | `COLLECT_FLW_SECRET_KEY`, `COLLECT_FLW_PUBLIC_KEY`, `COLLECT_FLW_ENCRYPTION_KEY`, `COLLECT_FLW_SECRET_HASH` (per environment) |
| **Unblock steps** | 1. Log in to the Flutterwave dashboard for the Collect account. 2. Settings → API Keys. 3. Copy the **test** triplet into the sandbox deployment's variables. 4. Set a webhook secret hash (Settings → Webhooks) and copy it to `COLLECT_FLW_SECRET_HASH`. 5. Repeat separately for live. |
| **Blocked until resolved** | any live provider round-trip: charge creation, verification, refunds, settlement reads, payouts |
| **Not blocked** | schema, auth, RBAC, RLS, API keys, idempotency, API surface, dashboards, checkout UI, outbound webhooks, fee/ledger logic, all unit tests |
| **Design accommodation** | `FlutterwaveAdapter` reads credentials through a config object. Absent them, startup validation reports the provider unconfigured and every provider call raises a named configuration error. **No synthetic success path exists.** |
| **Do not** | commit credentials; infer environment from key presence; fall back to the consumer app's `FLW_SECRET_KEY` |

---

### 🔴 `FLW-MERCHANT-STRUCTURE` — which v3 subaccount product is the platform model

| | |
|---|---|
| **What is missing** | Written confirmation of **which** Flutterwave v3 subaccount product the platform model uses, and how a collection reaches a merchant's balance. |
| **Why it matters** | The two documented products have materially different money flows, reconciliation models and regulatory postures. Prompt §7 says "a supported subaccount structure … on v3"; prompt §19 says funds settle into "Flutterwave MFB wallets" and *not* to each merchant's own bank account. Those point at different features. |
| **The candidates** | **Model A — collection subaccounts + split** (`POST /v3/subaccounts` → `RS_…`, `subaccounts[]` on charge). Flutterwave splits each charge and settles the merchant's share **to the merchant's own bank account**. PulsePay never holds merchant funds.<br>**Model B — payout subaccounts** (`POST /v3/payout-subaccounts` → `PSA…`). Each merchant gets an NGN wallet reported as `"bank_name": "Flutterwave MFB"`. Withdrawal to the merchant's bank via `POST /v3/transfers` with `debit_subaccount`. Per-merchant balance via `GET /v3/payout-subaccounts/{ref}/balances`.<br>**Model C — hybrid.** Collect into PulsePay's F4B account, move funds wallet-to-wallet into each merchant's PSA, merchant withdraws. This exists because PSA documentation describes funding via the wallet's virtual account or wallet-to-wallet — **not** via a collection settling directly into a PSA. |
| **Reading of the evidence** | §19's wording matches **Model B/C**. It is not confirmed, and will not be assumed. |
| **Questions for Flutterwave** | 1. For our platform model, do we use collection subaccounts (`RS_`), payout subaccounts (`PSA`), or both? 2. Can a collection/charge settle **directly** into a merchant's PSA wallet? If not, what is the supported path from collection to per-merchant balance? 3. Is `is_f4b_account` splitting relevant to our model? 4. Are PSA wallets available in test mode for our account, given the docs state production-live is a prerequisite? |
| **Unblock steps** | Send the four questions to Flutterwave account management / support; record the written answer in this file and set `COLLECT_FLW_MERCHANT_STRUCTURE`. |
| **Env var** | `COLLECT_FLW_MERCHANT_STRUCTURE` = `collection_subaccount_split` \| `payout_subaccount_wallet` \| `platform_of_record` — **no default; boot fails if unset** |
| **Design accommodation** | `collect.provider_accounts.structure` represents all three with no schema change. A `MerchantStructureStrategy` interface has one implementation per model, selected by the env var. **Switching is a config change plus one strategy class — never a migration or payment-engine redesign.** |
| **Blocked** | merchant provisioning at the provider; the payout source-of-funds path |
| **Not blocked** | everything else, including the payment engine, because the strategy is injected |

---

### 🔴 `FLW-EGRESS-IP` — static outbound IP for payouts

| | |
|---|---|
| **What is missing** | A stable outbound IP (or range) for `collect-api`, whitelisted on the Flutterwave account. |
| **Why blocked** | Every Flutterwave transfer/payout guide lists IP whitelisting as a prerequisite. Railway does not provide static egress IPs by default. |
| **Unblock steps** | 1. Choose an approach: Railway static-egress feature (if available on the plan), a NAT gateway, or a small fixed-IP egress proxy. 2. Provision it and record the IP(s). 3. Whitelist them in the Flutterwave dashboard. 4. Set `COLLECT_FLW_EGRESS_MODE` and, if proxying, `COLLECT_FLW_EGRESS_PROXY_URL`. |
| **Env vars** | `COLLECT_FLW_EGRESS_MODE` = `direct` \| `proxy`; `COLLECT_FLW_EGRESS_PROXY_URL` (required when `proxy`) |
| **Blocked** | all outbound payouts to merchant bank accounts |
| **Not blocked** | collections, verification, webhooks, ledger, settlement reads, the entire merchant-facing payout **API** and its records |
| **Design accommodation** | Payout egress is isolated behind a transport boundary in the adapter. Adding a fixed-IP proxy later is a configuration change. **The merchant-facing payout API contract does not move.** Payout requests are persisted and queued; if egress is unconfigured they remain in a `blocked_infrastructure` state with a named reason, visible in the admin panel — never silently dropped, never falsely marked paid. |

---

### 🟠 `FLW-SETTLEMENT-APPROVAL` — settlement enablement and destination

| | |
|---|---|
| **What is missing** | Confirmation that the account is approved for settlement, and what the configured settlement destination is (linked bank account vs F4B wallet). |
| **Why blocked** | A dashboard/account state we cannot read. Flutterwave documents that **only live transactions are settlement-eligible**, so settlement cannot be exercised in sandbox at all. |
| **Env vars** | `COLLECT_FLW_SETTLEMENT_DESTINATION` = `wallet` \| `bank_account`; `COLLECT_SETTLEMENT_SIMULATION_ENABLED` (sandbox only) |
| **Unblock steps** | 1. Confirm settlement approval status with Flutterwave. 2. Configure the settlement destination in the dashboard. 3. Record it here and set the env var. |
| **Blocked** | end-to-end settlement verification; real settlement data in sandbox |
| **Not blocked** | settlement schema, settlement read/normalisation code, reconciliation logic, dashboard screens |
| **Design accommodation** | Sandbox shows an explicit **"not available in sandbox"** state — never a fabricated figure. A settlement **simulator** exists for sandbox to exercise the `pending → available` transition; it is structurally incapable of running in production (guarded by `COLLECT_APP_ENV` and asserted by a test). |

---

### 🟠 `FLW-METHODS` — which payment methods are enabled

| | |
|---|---|
| **What is missing** | The list of collection methods actually enabled on the account (card, bank transfer, USSD, mobile money), and which require additional approval. |
| **Why blocked** | Account-level configuration. Flutterwave documents that some methods need approval. |
| **Unblock steps** | Request the enabled-methods list in writing; load it into `provider_capabilities`. |
| **Config** | `provider_capabilities` rows, seeded from configuration — not hard-coded |
| **Blocked** | offering a method to merchants |
| **Not blocked** | the capability architecture itself |
| **Design accommodation** | Methods are capability rows resolved at runtime (`currency × provider × method → enabled`). An unconfirmed method is simply **absent** from capabilities, so checkout never offers it and the API rejects it with a distinct error. No method is implemented merely because it is documented. |

---

### 🟠 `FLW-WEBHOOK-SIG` — webhook signature scheme

| | |
|---|---|
| **What is missing** | Written confirmation of the signature scheme for the Collect account's webhooks. |
| **Why uncertain** | For **v3**, Flutterwave sends the dashboard secret hash in a `verif-hash` header, compared for equality — this is what the existing consumer integration does, and it is the scheme we implement. However, the **current v4 webhooks page contradicts itself**: its "Verifying Webhook Signature" section describes `HMAC-SHA256` over the raw body delivered as `flutterwave-signature`, while the framework examples on the *same page* compare the header for equality against the raw secret. Both cannot be correct. |
| **Additional inconsistencies observed** | Charge webhooks use a top-level `id` (`wbk_…`); the transfer webhook example uses `webhook_id`. The documented dedupe guidance keys on `payload.id`, which is the *webhook* id, not the transaction id — deduping on it could double-process a retry that carries a fresh webhook id. |
| **Unblock steps** | 1. Ask Flutterwave to confirm, in writing, the header name, algorithm, encoding and secret source for our account. 2. Verify empirically against a real sandbox delivery. 3. Record the answer here. |
| **Env vars** | `COLLECT_FLW_SECRET_HASH`, `COLLECT_FLW_WEBHOOK_SIG_SCHEME` = `verif_hash_equality` \| `hmac_sha256_base64` |
| **Blocked** | verification against real provider deliveries |
| **Not blocked** | the verification code, which is written for both schemes behind one adapter function and selected by config |
| **Design accommodation** | `authenticate()` is a per-provider, per-scheme function. Comparison is **timing-safe** in both schemes (the documented sample uses `===`; we do not). It **fails closed** when the hash or header is absent. Dedupe keys on `(type, data.id, data.status)` with the webhook id stored for audit, rather than trusting a single ambiguous field. |
| **Do not** | guess the algorithm; implement only one scheme and hope |

---

### 🟠 `FLW-ACCOUNT-SEPARATION` — one Flutterwave account or two

| | |
|---|---|
| **What is missing** | A decision on whether Collect uses a **separate** Flutterwave account from the consumer app. |
| **Why it matters** | The consumer app already integrates Flutterwave v3 for wallet funding and bills, with one global credential pair and one dashboard-configured webhook URL. If Collect shares the account: (a) both products' `charge.completed` events may arrive at one URL; (b) both share one `FLW_SECRET_HASH`, so either endpoint would validate the other's events; (c) settlement and reporting commingle, making reconciliation materially harder. |
| **Recommendation** | A **separate Flutterwave account** for Collect. |
| **Unblock steps** | Decide; if separate, provision the account and use it for `COLLECT_FLW_*` only. |
| **Env var** | `COLLECT_FLW_REFERENCE_PREFIX` (default `PPC`) |
| **Design accommodation** | All Collect provider references are namespaced with a distinct prefix, and the inbound handler **ignores any event whose reference is not in the Collect namespace**. This makes shared-account operation safe even if it is chosen, and is a defence-in-depth measure regardless. |
| **Do not** | reuse the consumer app's `FLW_SECRET_KEY` or `FLW_SECRET_HASH` for Collect under any circumstances |

---

### 🟡 `FLW-LIMITS-FEES` — payout limits, fees, cut-off times

| | |
|---|---|
| **What is missing** | Per-transaction and daily payout limits, the fee schedule, and cut-off times for our account. |
| **Why blocked** | Commercial/account terms, not public documentation. |
| **Known from documentation (v3, must still be confirmed for our account)** | Split payments attract **7.5% VAT on the transaction fee**. A **CBN stamp duty of ₦50** applies above ₦10,000, debited from settlement. If a flat split exceeds the settlement after stamp duty, **no split occurs** and the whole settlement goes to the main account. |
| **Env vars / config** | `fee_rules` rows; `COLLECT_PAYOUT_MIN_MINOR`, `COLLECT_PAYOUT_MAX_MINOR`, `COLLECT_PAYOUT_DAILY_CAP_MINOR` — **no defaults** |
| **Unblock steps** | Obtain the schedule in writing; load into `fee_rules` and the limit variables. |
| **Design accommodation** | Fees are configuration plus provider-reported actuals. **Provider-reported fees are recorded as reported, never recomputed.** Limits unset ⇒ payout initiation is refused with a named configuration error, rather than defaulting to a guessed ceiling. |
| **Do not** | hard-code the §19 settlement timelines as universal behaviour; they are configuration with provider-reported actuals |

---

### 🟡 `DNS-DOMAINS` — domains and TLS

| | |
|---|---|
| **What is missing** | Confirmation that the four hostnames are available and delegable. |
| **Proposed** | `api.pulsepay.com.ng`, `business.pulsepay.com.ng`, `pay.pulsepay.com.ng`, `collect-admin.pulsepay.com.ng` |
| **Env vars** | `COLLECT_API_BASE_URL`, `COLLECT_DASHBOARD_URL`, `COLLECT_CHECKOUT_BASE_URL`, `COLLECT_ADMIN_URL`, `COLLECT_CORS_ALLOWED_ORIGINS` |
| **Design accommodation** | All hostnames are configuration. CORS is an explicit allow-list that **fails closed** — an unset origin list refuses cross-origin requests rather than allowing all. |

---

### 🟡 `SECRETS-KMS` — encryption key for data at rest

| | |
|---|---|
| **What is missing** | A dedicated encryption key for Collect's sensitive fields (director BVN/NIN, webhook signing secrets, MFA secrets). |
| **Env var** | `COLLECT_ENCRYPTION_KEY`, `COLLECT_API_KEY_PEPPER` |
| **Unblock steps** | Generate strong keys, store in the deployment's secret manager, document rotation. |
| **Design accommodation** | Boot fails closed if unset in `sandbox`/`production`. BVN/NIN are encrypted at rest and **never** returned by any API — only `*_last4` and a verified flag. |
| **Do not** | reuse the consumer `KYC_ENCRYPTION_KEY` |

---

### 🟡 `LEGAL-CBN` — licensing position

| | |
|---|---|
| **What is missing** | Legal/compliance confirmation that PulsePay may onboard third-party merchants and handle their collections under its CBN licence, including any requirement to segregate merchant funds. |
| **Why it matters** | Under Models B/C (§10.3 of `ARCHITECTURE.md`) merchant funds sit in wallets PulsePay controls — the heaviest regulatory posture. Under Model A, Flutterwave settles merchants directly and PulsePay never holds their funds. |
| **Blocked** | **production launch only** |
| **Not blocked** | development, sandbox operation, and all testing |

---

## Summary: what is blocked vs buildable

**Blocked end-to-end until an external item is resolved**
- live provider charge/verify round-trip → `FLW-CRED`
- merchant provisioning at the provider → `FLW-MERCHANT-STRUCTURE`, `FLW-CRED`
- outbound payouts leaving our network → `FLW-EGRESS-IP`, `FLW-CRED`
- real settlement data → `FLW-SETTLEMENT-APPROVAL` (live-only by provider design)
- webhook verification against real deliveries → `FLW-WEBHOOK-SIG`, `FLW-CRED`
- production launch → `LEGAL-CBN`

**Buildable and testable now, with no external dependency**
schema and migrations · merchant auth, RBAC, MFA · tenant isolation and RLS with proof tests ·
API key issuance/rotation/revocation · idempotency including `indeterminate` · the full `/v1` API
surface and validation · onboarding and KYB with all document rules · outbound webhook engine and
worker · fee engine · double-entry ledger · reconciliation logic · currency/capability configuration ·
merchant dashboard · developer dashboard and docs · checkout UI and state machine · platform admin ·
audit logging · observability · and every unit/integration/failure test that does not require a live
provider call.

---

## Added during bank-transfer / virtual-account design (see `MONEY-FLOW.md`)

### 🔴 `COLLECT-CUSTOMER-SEMANTICS` — who "customer" means in the virtual-account flow

| | |
|---|---|
| **What is missing** | Confirmation of which party gets a virtual account and whose balance is credited. |
| **Why it matters** | "Customer" resolves three ways: the **merchant** (consistent with Collect), the merchant's **end payer** (a wallet product, not collections), or a **consumer app user** (would contradict `FlutterwaveInboundWebhook.ts:4-7`, which prohibits Flutterwave bank-transfer inflows to a NUBAN because 9PSB owns them, and would breach the instruction to keep the two products separate). |
| **Working assumption** | Merchant. `MONEY-FLOW.md` is written on that basis and must not be implemented until confirmed. |
| **Blocked** | virtual-account provisioning, attribution, and which balance the ledger credits |

### 🟠 `FLW-MFB-ACCOUNT-IDENTITY` — which "Flutterwave MFB account" is the settlement destination

| | |
|---|---|
| **What is missing** | Which Flutterwave product the phrase "our own Flutterwave-powered Microfinance Bank account" refers to. |
| **Why it matters** | `"bank_name": "Flutterwave MFB"` appears in **three** products' responses: virtual accounts, payout subaccount (PSA) wallets, and settlement destinations. Each implies a different settlement configuration and a different payout source of funds. |
| **Unblock steps** | Confirm the configured settlement destination in the Flutterwave dashboard and record whether payouts debit the F4B/payout balance or a PSA wallet. |
| **Env var** | `COLLECT_FLW_SETTLEMENT_DESTINATION`, `COLLECT_FLW_PAYOUT_SOURCE` |
| **Design accommodation** | The payout source is an adapter-level strategy detail; the ledger's `FLW Settled Cash` account is the same either way. |

### 🟠 `FLW-VA-STATIC-IDENTITY` — BVN/NIN for static virtual accounts

| | |
|---|---|
| **What is missing** | A decision on whose BVN/NIN is used for a per-merchant **static** virtual account. |
| **Why blocked** | Flutterwave requires a BVN or NIN to create a static NGN virtual account. A business does not have one; a director does. |
| **Unblock steps** | Either (a) offer **dynamic** VAs only, which need no BVN — recommended default; or (b) confirm that a director's BVN/NIN may be collected and used, with consent and encryption at rest. |
| **Env var** | `COLLECT_VA_MODE` = `dynamic_only` \| `dynamic_and_static` |
| **Blocked** | static per-merchant virtual accounts |
| **Not blocked** | dynamic VA per payment, which is the default checkout path |


---

## Added during Phase 2 (database and configuration)

### 🔴 `DB-ROLES` — two database connections, and the app must not be the owner

| | |
|---|---|
| **What is needed** | A Postgres role `collect_app` for the application and a separate owner-rights connection for migrations. |
| **Why it is critical, not cosmetic** | Verified empirically: **a superuser bypasses row-level security even with `FORCE ROW LEVEL SECURITY` set.** If the application connects as the database owner or a superuser, every tenant-isolation policy remains visible in the schema and silently does nothing. Tenant isolation would appear correct in review and be absent in production. |
| **Env vars** | `COLLECT_DATABASE_URL` — must authenticate as `collect_app`.<br>`COLLECT_MIGRATION_DATABASE_URL` — owner rights; required outside `development`. |
| **Unblock steps** | 1. Run migrations, which create the `collect_app` and `collect_service` roles idempotently. 2. Give `collect_app` a password / login: `ALTER ROLE collect_app LOGIN PASSWORD '…'`. 3. Point `COLLECT_DATABASE_URL` at it. 4. Confirm it is **not** a superuser and **not** the owner of the `collect` schema. 5. Keep the owner connection only in `COLLECT_MIGRATION_DATABASE_URL`. |
| **Verification** | `SELECT rolsuper FROM pg_roles WHERE rolname = current_user;` must return `false` on the runtime connection. |
| **Design accommodation** | `config/env.ts` requires the two URLs separately and refuses to fall back outside development. The service role is granted cross-tenant access by an explicit policy rather than `BYPASSRLS`, so it needs no superuser to provision. |
| **Note** | Managed Postgres commonly hands out a superuser as the default user. Using it as `COLLECT_DATABASE_URL` would disable tenant isolation. This is the single most important operational requirement in this document. |

### 🟡 `COLLECT-APP-ENV` — the environment must be stated, never inferred

| | |
|---|---|
| **Env var** | `COLLECT_APP_ENV` ∈ `development` \| `sandbox` \| `production` — **no default** |
| **Why** | Flutterwave v3 has no separate sandbox host, so nothing about the deployment reveals which environment it is. The only source of truth is this variable. |
| **Behaviour** | Validated against an allow-list at boot, **after trimming**, and the process refuses to start on an unrecognised value. A `NODE_ENV` of `"production "` — one trailing space — once silently disabled CORS, cookie `Secure` and HSTS in this repository; every read here trims and rejects rather than falling through to the least-safe branch. |
| **Derived** | `dataEnvironment()` maps `development`/`sandbox` → `sandbox` data and `production` → `production` data, so a developer running locally cannot read live rows even holding a live credential. |

### 🟡 `SECRETS-KMS` — encryption keys (expanded from Phase 1)

| | |
|---|---|
| **Env vars** | `COLLECT_ENCRYPTION_KEY` — director BVN/NIN, TOTP secrets, webhook signing secrets.<br>`COLLECT_API_KEY_PEPPER` — mixed into the API key hash so a database leak yields no usable credential. |
| **Schema support** | Columns are `bytea` behind a distinct Drizzle `encrypted()` type, so reading one without going through the decryption helper is visible in review. `business_directors` has a check constraint keeping ciphertext and its display `*_last4` consistent, so a display value can never exist without the ciphertext it came from. |
| **Do not** | reuse the consumer platform's `KYC_ENCRYPTION_KEY` |

### Environment variables introduced so far

| Variable | Required in | Purpose |
|---|---|---|
| `COLLECT_APP_ENV` | all | explicit environment; no default |
| `COLLECT_DATABASE_URL` | all | runtime connection, **as `collect_app`** |
| `COLLECT_MIGRATION_DATABASE_URL` | sandbox, production | migrations, owner rights |
| `COLLECT_ENCRYPTION_KEY` | sandbox, production | encryption at rest |
| `COLLECT_API_KEY_PEPPER` | sandbox, production | API key hashing |
| `COLLECT_FLW_SECRET_KEY` | when provider is wired | see `FLW-CRED` |
| `COLLECT_FLW_PUBLIC_KEY` | when provider is wired | see `FLW-CRED` |
| `COLLECT_FLW_ENCRYPTION_KEY` | when provider is wired | see `FLW-CRED` |
| `COLLECT_FLW_SECRET_HASH` | when provider is wired | webhook authentication |
| `COLLECT_FLW_BASE_URL` | when provider is wired | provider host |
| `COLLECT_FLW_MERCHANT_STRUCTURE` | before provisioning | see `FLW-MERCHANT-STRUCTURE` |
| `COLLECT_FLW_EGRESS_MODE` | before payouts | `direct` \| `proxy` |
| `COLLECT_FLW_EGRESS_PROXY_URL` | when `proxy` | fixed-IP egress |
| `COLLECT_FLW_SETTLEMENT_DESTINATION` | before settlement | `wallet` \| `bank_account` |
| `COLLECT_FLW_PAYOUT_SOURCE` | before payouts | source of funds |
| `COLLECT_FLW_REFERENCE_PREFIX` | all | namespaces Collect references (default `PPC`) |
| `COLLECT_VA_MODE` | before static VAs | `dynamic_only` \| `dynamic_and_static` |
| `COLLECT_PAYOUT_MIN_MINOR` | before payouts | no default; see `FLW-LIMITS-FEES` |
| `COLLECT_PAYOUT_MAX_MINOR` | before payouts | no default |
| `COLLECT_PAYOUT_DAILY_CAP_MINOR` | before payouts | no default |
| `COLLECT_SETTLEMENT_SIMULATION_ENABLED` | sandbox only | must be inert in production |
| `COLLECT_API_BASE_URL` | all | public API host |
| `COLLECT_DASHBOARD_URL` | all | merchant dashboard host |
| `COLLECT_CHECKOUT_BASE_URL` | all | checkout host |
| `COLLECT_ADMIN_URL` | all | admin panel host |
| `COLLECT_CORS_ALLOWED_ORIGINS` | all | explicit allow-list, fails closed |

Only the first five are read by code today. The rest are declared here so the deployment checklist is
complete and nothing is discovered late; each is introduced by the phase that uses it.


---

## `DB-ROLES` — production provisioning runbook

Expanded in Phase 3 at the owner's request. This is the exact sequence for a
production or sandbox database. **Nothing here belongs in source control**; the
password is generated at provisioning time and stored only in the deployment's
secret manager.

### Why this matters more than anything else in this document

A superuser **bypasses row-level security even when `FORCE ROW LEVEL SECURITY` is
set**. If the application connects as a superuser or as the owner of the `collect`
schema, every tenant-isolation policy remains visible in the schema and enforces
nothing. Tenant isolation would pass code review, pass a schema inspection, and be
absent in production.

Managed Postgres providers hand out a superuser as the default user, so this is the
likely accident rather than an exotic one.

### 1. Run migrations as the owner

```bash
export COLLECT_APP_ENV=production
export COLLECT_MIGRATION_DATABASE_URL='postgres://<owner>:<password>@<host>/<db>'
pnpm --filter @workspace/collect-api run db:migrate
```

Migrations create the `collect_app` and `collect_service` roles idempotently, grant
them table and sequence privileges, revoke privileges on platform-only tables from
`collect_app`, and apply `ALTER DEFAULT PRIVILEGES` so tables added later inherit
the grants. They also **fail** if any table ends up without forced row-level
security and a `service_access` policy.

### 2. Give the application role a login

```sql
-- Generated at provisioning time. Never committed, never reused between
-- environments, never the same as the owner password.
ALTER ROLE collect_app     WITH LOGIN PASSWORD '<generated>';
ALTER ROLE collect_service WITH LOGIN PASSWORD '<generated>';

-- Explicitly deny everything that would defeat row-level security.
ALTER ROLE collect_app     WITH NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT;
ALTER ROLE collect_service WITH NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT;

-- Neither role may reach the consumer platform's tables. The application does not
-- import @workspace/db at all, so this is belt-and-braces for a hand-written query.
REVOKE ALL ON SCHEMA public FROM collect_app, collect_service;
```

`NOBYPASSRLS` is stated explicitly rather than relied upon as the default, because
it is the one attribute whose accidental presence silently disables the entire
isolation model.

### 3. Verify before trusting it

```sql
-- Must return false for both.
SELECT rolname, rolsuper, rolbypassrls
  FROM pg_roles WHERE rolname IN ('collect_app', 'collect_service');

-- Must NOT be the owner of the collect schema.
SELECT nspname, pg_get_userbyid(nspowner) AS owner
  FROM pg_namespace WHERE nspname = 'collect';

-- Must be refused: platform tables are revoked from the tenant role.
SET ROLE collect_app;
SELECT * FROM collect.currency_config;   -- expect: permission denied (42501)
RESET ROLE;
```

The application performs the first of these itself at startup — `connect().verify()`
in `src/db/connection.ts` refuses to run when the runtime role is a superuser, and
the error names this document.

### 4. Point the application at the restricted role

```
COLLECT_DATABASE_URL=postgres://collect_app:<generated>@<host>/<db>?sslmode=require
COLLECT_MIGRATION_DATABASE_URL=postgres://<owner>:<password>@<host>/<db>?sslmode=require
```

`COLLECT_DATABASE_URL` is what the running service uses. The migration URL is
supplied only to a deploy step or an operator shell, never to the application
process.

### Rotation

Rotating the application password is a password change on the role plus a variable
update; no schema change and no downtime beyond a connection-pool cycle. Rotating
the **owner** password affects only the migration step.

### What each role may do

| | `collect_app` | `collect_service` |
|---|---|---|
| Tenant tables | only rows matching `app.business_id` **and** `app.environment` | all rows |
| Platform tables (`currency_config`, `provider_webhook_events`, `reconciliation_runs`, …) | **privileges revoked** | full access |
| `collect.schema_migrations` | **privileges revoked** | **privileges revoked** |
| DDL | none | none |
| Consumer `public` schema | revoked | revoked |
| Used by | request handling | webhook ingestion, reconciliation, settlement sync, platform admin, credential verification |

`collect_service` is broad by necessity: an inbound provider webhook has no merchant
until it has been attributed, and reconciliation is cross-tenant by nature. It is a
separate role precisely so that breadth is explicit and auditable rather than a
capability quietly attached to the request path.


---

## Added during Phase 4 (provider abstraction and the Flutterwave v3 adapter)

### 🔴 `FLW-VA-SPLIT` — can a virtual-account inflow be split to a collection subaccount?

| | |
|---|---|
| **What is missing** | Confirmation of whether a split can be attached to a **virtual account**, either at creation on `POST /v3/virtual-account-numbers` or on the charge the inflow produces. |
| **What the documentation says** | Split payments are documented as a parameter on a **charge**. They are **not** documented on virtual-account creation. |
| **Why it matters** | Bank transfer to a virtual account is the primary collection method for this product. If a split cannot be expressed on that flow, then the `collection_subaccount_split` structure — the one where merchant funds never pass through a PulsePay balance — cannot be used for the method the product is built around. That is a structural conclusion, not a detail. |
| **Why we did not guess** | An undocumented `subaccounts` parameter would most likely be **silently ignored**. Every inflow would land in PulsePay's own Flutterwave balance while our records showed each merchant as settled. The result is an unfunded liability that grows with volume and stays invisible until a merchant asks for money we do not hold. There is no error, no failed request, and nothing in a test suite that would catch it. |
| **Current behaviour** | `collectionSubaccountSplitStrategy.decorateVirtualAccount()` **refuses**, returning an error naming this blocker. The refusal is loud on day one, which is the entire point. |
| **Unblock steps** | 1. Ask Flutterwave support whether a split can be attached to a virtual account, and if so at which call. 2. If **yes**: enable the parameter in `strategies/collectionSubaccountSplit.ts` and verify against a sandbox inflow that the subaccount balance actually moves — a request that returns `success` is not evidence the split applied. 3. If **no**: remove `collection_subaccount_split` from `MERCHANT_STRUCTURES` and record that PulsePay necessarily holds merchant funds, which is the heavier regulatory posture and interacts with `LEGAL-CBN`. |
| **Blocked** | the `collection_subaccount_split` structure for bank-transfer collections |
| **Not blocked** | `payout_subaccount_wallet` and `platform_of_record`, which do not require a split at collection time; both are implemented and selectable |
| **Blocked test** | `__tests__/blocked-by-provider.test.ts` → `[BLOCKED:FLW-VA-SPLIT]` |

### Why this blocker exists at all

It was found by writing the strategy, not by reading requirements. The
`collection_subaccount_split` structure was the most attractive of the three on
regulatory grounds — merchant funds never touch a PulsePay balance, so there is no
payable to hold. Implementing it surfaced that the mechanism it depends on is
documented on a different call from the one this product uses.

That is worth stating plainly because the alternative path was available and
comfortable: pass a `subaccounts` array to virtual-account creation, observe a
`200`, and record the structure as working. It would have passed review.

### Phase 4 environment variables

| Variable | Required in | Purpose |
|---|---|---|
| `COLLECT_FLW_SECRET_KEY` | when the provider is wired | provider authentication. **Its prefix is asserted against `COLLECT_APP_ENV` and a mismatch refuses to serve** |
| `COLLECT_FLW_SECRET_HASH` | before webhooks | inbound delivery authentication; without it every real delivery is rejected |
| `COLLECT_FLW_TIMEOUT_MS` | optional | default `30000`; must be an integer in 1000–120000 |
| `COLLECT_FLW_EGRESS_WHITELISTED` | before payouts | **operator assertion, default `false`.** There is no API that reports whether our IP is whitelisted, and the only way to discover it empirically is to attempt a real payout |
| `COLLECT_FLW_MERCHANT_STRUCTURE` | before provisioning | **no default**; see `FLW-MERCHANT-STRUCTURE` |

### The key/environment assertion, and why it is a hard refusal

Flutterwave v3 serves both environments from `api.flutterwave.com`. Test mode is
expressed **only** by which secret key you hold. Nothing about the host, the request,
or the response reveals which one you are talking to.

So a deployment holding the wrong key looks completely healthy while either:

- moving **real money against test data** (live key in sandbox), or
- accepting **payments that do not exist** (test key in production).

`assertKeyMatchesEnvironment` compares the key prefix to `COLLECT_APP_ENV` and refuses.
An unrecognisable value — a truncated paste, the public key pasted into the secret
field — is also a refusal, never a guess: neither possible default is defensible.

The registry converts that refusal into an **unconfigured provider** rather than
letting it crash the process. Crashing would take down collections, the merchant
dashboard, and the admin console — which is where an operator would go to find out
what is wrong. Refusing every provider call keeps the platform serving while making
the misconfiguration loud, specific, and impossible to transact through.

### Capability gates: two of them, and both must pass

| Gate | Question it answers | Where it lives |
|---|---|---|
| `provider.capabilities()` | Does our adapter implement a **documented** provider endpoint for this? | `providers/flutterwave/FlutterwaveProvider.ts`, backed by the endpoint inventory in `v3/endpoints.ts` |
| `provider_capabilities` table | Is our **Flutterwave account permitted** to do this? | database, seeded **empty** on purpose |

The engine must satisfy both. They are different questions: an endpoint can be
documented and perfectly implemented while our account is not enabled for it
(`FLW-METHODS`, `FLW-SETTLEMENT-APPROVAL`). The table stays empty until each row can
be justified by an observed provider response, per the standing instruction not to
seed unconfirmed capabilities.

### One documented endpoint has weaker provenance than the rest

`POST /v3/accounts/resolve` is recorded in `v3/endpoints.ts` with provenance
`corroborated` rather than `documented`. It is used to confirm a destination account
before money is sent to it, so a wrong mapping here sends a payout to an
unverified account. It must be checked against a sandbox call before the payout path
is enabled, and the endpoint inventory carries that provenance field precisely so the
distinction is not lost.


---

## Added during Phase 6 (HTTP/API layer)

No new external provider dependency. `FLW-VA-SPLIT` remains **blocked and unchanged**: the
API surfaces the strategy's refusal as a `501` naming the blocker rather than issuing a
virtual account that would collect into PulsePay's balance while our records showed the
merchant as settled.

### Phase 6 environment variables

| Variable | Required in | Purpose |
|---|---|---|
| `PORT` | all | listen port; defaults to 8080 |
| `COLLECT_CORS_ALLOWED_ORIGINS` | all | **fails closed.** Comma-separated exact origins. Unset allows no browser origin; `*` is refused at configuration time |
| `COLLECT_REQUIRE_HTTPS` | optional | defaults to true in production. Plaintext is refused without reading the credential |
| `COLLECT_TRUST_PROXY` | when behind a proxy we control | permits `X-Forwarded-Proto` and `X-Forwarded-For` to be believed. **Leave false on a directly exposed service** |
| `COLLECT_RATE_LIMIT_MAX` | optional | default 300 per credential per window |
| `COLLECT_RATE_LIMIT_WINDOW_MS` | optional | default 60000 |

### `COLLECT_TRUST_PROXY` is a security control, not a convenience

`X-Forwarded-Proto` is client-settable. Trusting it on a directly exposed service lets any
caller defeat the HTTPS guard by asserting the guard has already been satisfied — which is
worse than not having the guard, because the deployment looks protected. The same applies to
`X-Forwarded-For` and the client address we record.

Set it to `true` only when every request genuinely passes through a proxy that overwrites
those headers.

### 🟡 `OPS-RATE-LIMIT-STORE` — the rate limiter is per process

| | |
|---|---|
| **What is missing** | A shared counter store (Redis, or a Postgres table with a short TTL). |
| **Current behaviour** | In-memory fixed window, per process. Across N instances the effective limit is **N × max**. |
| **Why it shipped anyway** | The alternative is no limit at all until the store exists, and N × max is strictly better than unbounded. |
| **Design accommodation** | `RateLimiter` is an interface with one method. A shared store is a constructor argument to `createApp`, not a rewrite. |
| **Unblock steps** | Provision a shared store, implement `RateLimiter` against it, pass it to `createApp`. No route or middleware changes. |
| **Not blocked** | Everything else. Per-account lockout for authentication already exists from Phase 3 and is unaffected. |

### Deployment note: run migrations before starting

`main.ts` calls `connection.verify()` at boot, which **refuses to continue if the runtime
connection is a superuser**. That is the single most consequential misconfiguration
available: row-level security does not apply to a superuser even with `FORCE ROW LEVEL
SECURITY` set, so every tenant policy would remain visible in the schema and do nothing.

Managed Postgres commonly hands out a superuser as the default user, so this is a live risk.
See the `DB-ROLES` runbook above.


---

## Added during Phases 7–8 (checkout, sessions, outbound webhooks)

No new external PROVIDER dependency. `FLW-VA-SPLIT` remains blocked and untouched. Two
new configuration requirements and one documented residual.

### Phase 7–8 environment variables

| Variable | Required in | Purpose |
|---|---|---|
| `COLLECT_ENCRYPTION_KEY` | sandbox, production | AES-256 key (hex or base64, 32 bytes). Encrypts MFA secrets AND webhook signing secrets. **MFA and webhook registration return a named 501 without it.** In development it may be absent |
| `COLLECT_SESSION_COOKIE_SAMESITE` | optional | `lax` (default) or `none`. `lax` is correct when the API and frontends are subdomains of one registrable domain; `none` is for a cross-domain deployment and forces `Secure` |

`COLLECT_ENCRYPTION_KEY` is not new to the platform — Phase 2 reserved it — but Phase 7 is
the first code that reads it, so a sandbox or production deployment now genuinely needs it
set. `main.ts` reports the provider and readiness at boot; a missing key surfaces as a 501
on the MFA and webhook-registration routes rather than a crash, matching the unconfigured-
provider posture.

### 🟡 `WEBHOOK-EGRESS-SSRF` — the outbound egress is not DNS-rebinding-proof

| | |
|---|---|
| **What is covered now** | `assertSafeWebhookUrl` refuses, at registration, a URL whose host is a literal loopback / RFC 1918 / link-local (incl. the `169.254.169.254` cloud-metadata address) / CGNAT / IPv6 ULA address, or an internal hostname (`localhost`, `*.local`, `*.internal`). The transport also refuses redirects. |
| **The residual** | A hostname that passes the check at registration but RESOLVES to a private address at delivery time — DNS rebinding — is not caught, because the check is on the literal host, not on the resolved address at send time. |
| **Why it shipped anyway** | The literal-address check stops the overwhelmingly common SSRF payloads, and the residual requires either resolving-and-pinning in the transport or an egress proxy that enforces the policy at the network layer. Blocking every hostname would make webhooks useless. |
| **Design accommodation** | `WebhookTransport` is a one-method interface. A hardened implementation (resolve, reject private results, connect to the pinned address) or a fixed-egress proxy replaces `fetchWebhookTransport` without touching the dispatcher — the same seam the payout egress uses. |
| **Unblock steps** | Provision an egress proxy or implement a resolving transport; wire it into `startWebhookDispatcher`. No delivery-logic change. |
| **Not blocked** | Everything else. Signing, retry, auto-disable and the registration-time refusals are complete and tested. |

### Note on the two documented operational residuals

`OPS-RATE-LIMIT-STORE` (per-process rate limiting) and `WEBHOOK-EGRESS-SSRF` are both
pre-production infrastructure requirements rather than provider blockers. Neither has a
`blockedTest` — they are limitations of an interim implementation, not capabilities that
cannot be exercised. Each sits behind an interface (`RateLimiter`, `WebhookTransport`) so
the production implementation is a constructor argument, not a rewrite.


---

## Reaffirmed in Phases 9–10 (fees, ledger, reconciliation, settlement)

No new external provider dependency. Two existing blockers are now load-bearing for the
financial layer, and one behaviour is worth recording explicitly.

### `FLW-LIMITS-FEES` — the provider fee is used only as reported, never computed

Phase 9 is where a provider fee could have crept into a merchant's financial record as an
assumption, and it does not. The ledger uses **only** `verified.providerFee` — the figure
the provider reported on the verify. If the provider reported none, none is posted, the
credit is flagged, and the true fee is reconciled at settlement rather than guessed. The
platform fee is a separate thing entirely — it is ours, comes from a configured `fee_rules`
row, and defaults to **zero** when no rule applies. Nothing in a merchant's balance is a
hard-coded or inferred provider fee. This blocker stays open until Flutterwave confirms the
fee schedule for our account; nothing in the platform waits on it, because the design does
not depend on knowing it in advance.

### `FLW-SETTLEMENT-APPROVAL` — settlement posting is gated on disclosed membership

Settlement recording is built and tested, but the ledger movement is posted only for the
transactions a settlement **discloses membership for**. A settlement with no membership is
stored and left un-posted, because attributing a lump to individual merchants without the
provider disclosing how would assume a settlement structure we have not confirmed. Real
settlement data exists only in live mode, so the live path is blocked; the posting shape is
proven with a constructed settlement.

| | |
|---|---|
| **What is missing** | Confirmed settlement structure for our account, and whether membership (which transactions a settlement covers) is disclosed. |
| **Current behaviour** | `recordSettlement` stores every settlement; posts `provider_clearing → settled_cash` per disclosed member; does not post or attribute an aggregate with no membership. |
| **Unblock steps** | Confirm the settlement report shape and membership disclosure in live mode, then either rely on membership or add a confirmed aggregate-attribution rule. |
| **Not blocked** | The double-entry shape, the fee-expense posting, and the merchant balance — none of which depend on settlement timing. |

### Reconciliation is built; the live pull is `FLW-CRED`

The reconciliation classifier and its persistence are complete and tested with injected
provider listings. Reading the real listing needs sandbox credentials, so the live pull is
the existing `FLW-CRED` blocker. The framework — detection of missing, duplicated, reversed
and mismatched transactions — is in place and does not itself wait on credentials.


---

## Added during Phases 11–12 (merchant dashboard, developer surface)

**No new external PROVIDER dependency.** All the blocked Flutterwave items remain blocked and
untouched: nothing in the dashboard fabricates provider data to fill a screen. A balance,
a settlement figure, a discrepancy or a fee shown to a merchant is whatever the backend
returned — and the backend still refuses to invent a provider fee (`FLW-LIMITS-FEES`), to
attribute an undisclosed settlement (`FLW-SETTLEMENT-APPROVAL`), or to offer an unconfirmed
method (`FLW-METHODS` / `FLW-VA-SPLIT`). The frontend cannot and does not paper over any of
these; where there is no data it renders an honest empty state.

This batch adds one **build-time** configuration requirement (a new deployable) and records
the frontend's session/CSRF posture. It introduces no new blocker id.

### `collect-merchant` build/runtime configuration

| Variable | Required in | Purpose |
|---|---|---|
| `COLLECT_API_BASE_URL` | **build** (all non-dev builds) | The origin the dashboard's `CollectClient` calls. The Vite build **fails without it**, so a bundle can never be produced pointing at the wrong or an unset API origin. In dev, a `/api` proxy (configured in `vite.config.ts`) stands in and the variable is not required. |

There is no secret in the frontend build. The dashboard authenticates with the **HttpOnly
session cookie** issued by the API (Phase 7); nothing is stored in JS-readable storage, and
there is no API key or provider credential embedded in the bundle. `COLLECT_API_BASE_URL` is
the only build input the app needs.

### Session-cookie and CSRF posture the deployment must satisfy

The dashboard relies on the API's existing transport controls; the deployment topology has
to be consistent with them:

- **Cookies travel via `credentials: "include"`.** The API's CORS is fail-closed and a
  cookie-writing request needs an allow-listed `Origin` (Phase 6 transport stage). The
  dashboard origin (`COLLECT_API_BASE_URL`'s counterpart) must be in the API's allow-list, or
  login is refused — by design, not by accident.
- **`COLLECT_SESSION_COOKIE_SAMESITE` must match the topology.** `lax` (default) is correct
  when the API and the dashboard are subdomains of one registrable domain; `none` (which
  forces `Secure`) is required for a cross-domain deployment. This is the same Phase 7
  variable — Phase 11 is simply the first consumer that makes the choice observable in a
  browser.
- **CSRF is the API's, unchanged.** The dashboard performs no CSRF bypass; state-changing
  calls go through the same allow-listed-Origin gate every other authenticated caller uses.

### The developer surface adds no provider credential path

API-key management (`routes/apiKeys.ts`) issues **PulsePay** keys for a merchant to call our
API; it is not a path to Flutterwave credentials and does not surface any (`FLW-CRED` is
unaffected). Keys are session-managed only, the secret is shown once and stored hashed, and
`api_keys:*` is not an API-key scope — so this surface widens no external dependency and
opens no new credential-handling requirement beyond the encryption key already recorded.


---

## Added during Phases 13–14 (currency/capability configuration, security + audit hardening)

**No new external PROVIDER dependency**, and — importantly — Phase 13 makes the existing
provider blockers *load-bearing in code* rather than only documented. `FLW-METHODS`,
`FLW-VA-SPLIT` and `FLW-CRED` now express themselves as an empty `provider_capabilities`
table: a capability nobody has confirmed is an absent row, and an absent row **refuses a
production collection** (`capability_unconfirmed`) while permitting a sandbox one for
integration. So enabling USD/EUR/GBP, or any method, later is a matter of inserting a
confirmed row once Flutterwave discloses support — no engine change, and nothing faked in
the meantime.

### `FLW-METHODS` / `FLW-CRED` — now enforced by capability resolution

| | |
|---|---|
| **What is missing** | Flutterwave's confirmation of which methods/currencies our account may collect, and sandbox credentials to exercise them. |
| **Current behaviour** | `provider_capabilities` is empty. `resolveCollectionCapability` refuses an unconfirmed capability in production and permits it in sandbox (adapter capability still gates the real call). No currency other than NGN is enabled in `currency_config`. |
| **Unblock steps** | Insert a confirmed, enabled `provider_capabilities` row per confirmed (environment, currency, method); enable the currency in `currency_config` if not already. No code change. |
| **Not blocked** | The resolver, the `/v1/currencies` read, the dashboard surface, and the enforcement at payment and link creation — all built and tested with the table empty. |

### `OPS-RATE-LIMIT-STORE` — now also covers the per-IP auth limiter

Phase 14 adds a per-IP brute-force limiter on the unauthenticated auth endpoints. It shares
the interim in-memory limitation already recorded for the per-credential limiter: per
process, so across N instances the effective ceiling is N × max. It is a **secondary**
defence — per-account lockout (Phase 3) is the primary brake — so the interim store is
acceptable, and the `RateLimiter` interface is the single swap point when a shared (Redis)
store lands. Tune the default down in production once that store exists.

### `DATA_RETENTION_POLICIES` — the access log accrues

The `api_logs` access log writes one row per request. It logs no request bodies and no
success payloads — only a masked error envelope on a failing response — but the rows
themselves accumulate. A retention/rotation policy is an operational decision, recorded here
rather than implemented; the table and its indexes exist, and pruning is a scheduled job.

### Phase 13–14 environment variables

| Variable | Required in | Purpose |
|---|---|---|
| `COLLECT_AUTH_RATE_LIMIT_MAX` | optional | Per-IP attempts against the auth endpoints per window. Default 60. Tune down in production (per process; see `OPS-RATE-LIMIT-STORE`). |
| `COLLECT_AUTH_RATE_LIMIT_WINDOW_MS` | optional | The window for the per-IP auth limiter. Default 60000. |

No new secret and no new provider credential is introduced. Currency and capability
configuration is data in `currency_config` / `provider_capabilities`, changed by a
service-role/admin write (the admin surface for it lands with `collect-admin`); the audit
and access logs write with the service role to tables that already existed since Phase 2.


---

## Reaffirmed in Phases 15–16 (integration/E2E testing, requirements audit)

**No new external dependency, and none removed.** The end-to-end suites were written specifically
so that proving the financial flow did NOT require unblocking anything: the provider is exercised
through the `CollectionProvider` interface with a double that returns only figures a real provider
reports. Nothing was faked to make an E2E test pass.

The blocked set grew from 14 tests to **17**, because three live-provider paths that only become
meaningful end to end were added and immediately declared blocked:

| New blocked test | Blocker |
|---|---|
| reconciles a window against a LIVE provider listing rather than an injected one | `FLW-CRED` |
| reads a REAL settlement report and reconciles it end to end | `FLW-SETTLEMENT-APPROVAL` |
| confirms the settled provider fee equals the fee reported at collection | `FLW-LIMITS-FEES` |

Totals: **17 blocked tests across 8 blockers** — `FLW-CRED` 5, `FLW-SETTLEMENT-APPROVAL` 3,
`FLW-LIMITS-FEES` 2, `FLW-MERCHANT-STRUCTURE` 2, `FLW-EGRESS-IP` 2, `FLW-METHODS` 1,
`FLW-WEBHOOK-SIG` 1, `FLW-VA-SPLIT` 1. Every id still has documented unblock steps in this
document, which a test asserts.

### `FLW-LIMITS-FEES` — the last unguessed number, now with a test waiting for it

Phase 15 added the comparison this blocker ultimately needs: at collection we post only the
provider's **reported** fee; at settlement the provider reveals what it actually took. Whether
those two agree is the question, and it now has a written-out test that runs the moment the fee
schedule is confirmed. Until then the design does not depend on knowing it — which is why nothing
is waiting on it.

### A note on what the audit does not claim

`REQUIREMENTS-AUDIT.md` §7 states it explicitly, and it belongs here too: no live provider
behaviour is verified, no load characteristics are established, and no production deployment is
exercised. `DB-ROLES`, `SECRETS-KMS`, `DNS-DOMAINS` and the egress items remain documented runbooks
rather than tested infrastructure.

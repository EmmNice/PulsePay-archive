# PulsePay Payment Collection — Architecture

**Status:** Phase 1 deliverable (audit + architecture plan). **No implementation code written yet.**
**Audience:** a coding agent or engineer taking over this project with no prior context.
**Companion documents:** `IMPLEMENTATION-STATUS.md`, `EXTERNAL-DEPENDENCIES.md`, `HANDOFF.md`.

---

## 1. What this product is

PulsePay Payment Collection ("Collect") is a **merchant acquiring / payment gateway** product. A
business signs up, integrates against a PulsePay API with PulsePay API keys, and collects money from
*its own* customers. PulsePay is the platform; Flutterwave is an underlying provider the merchant
never sees.

It is **not** the PulsePay consumer neobank. That product already exists in this repository and is
out of scope for all work described here.

### 1.1 Why it cannot reuse the consumer domain model

Verified against `lib/db/src/schema/schema.ts` at commit `eb4d3fa`:

| Constraint | Location | Consequence |
|---|---|---|
| `wallets.userId` is `NOT NULL UNIQUE REFERENCES users.id` | `schema.ts:13` | One wallet per human. A business is not a user. |
| `transactions` has no merchant / fee / split / settlement dimension | `schema.ts:19` | Cannot represent a collection on behalf of a third party. |
| Consumer money columns are `NUMERIC(10,2)` | throughout | Caps one row at ₦99,999,999.99 — too small for merchant aggregates. |
| ~11 child tables `NOT NULL REFERENCES users.id` / `wallets.id` | throughout | Any merchant entity grafted onto `users` inherits ~97 consumer-only columns. |

Per prompt §2 ("if existing architecture is unsuitable, document why before replacing it") this is
the documented reason. The Collect domain model is **additive and isolated**: a separate Postgres
schema, no foreign key crossing into consumer tables.

---

## 2. Repository audit (Phase 1)

Monorepo: pnpm workspaces over `artifacts/*`, `lib/*`, `lib/integrations/*`, `scripts`.
Package manager pinned `pnpm@10.34.5`; Node `>=20.19.0`.

| Concern | What exists today | Reuse decision |
|---|---|---|
| Backend | `@workspace/api-server` — Express 5, **165 non-test files, ~59,400 lines, 366 routes**, `routes/routes.ts` alone 14,248 lines | **Do not extend.** New service. Rationale §3.1 |
| Frontend | `@workspace/pulsepay-web` — React 19 + Vite + wouter, `APP_TARGET` selects customer vs admin entry point | **Reuse the pattern, not the package.** §3.3 |
| Mobile | `@workspace/pulsepay-mobile` — Expo | **Out of scope. Do not touch.** Active PR #191 |
| DB access | Drizzle ORM, single Postgres, `@workspace/db` | Extend with a new schema, additive only |
| Migrations | `drizzle-kit push` + hand-rolled `migrate_*.ts` in api-server + `verify-migrations.mjs` | New: versioned SQL migrations with a runner. §5.2 |
| Auth | express-session cookies, bcrypt cost 12, role booleans on `users` | **Separate identity store.** §6 |
| API convention | `/api/<area>/...`, **zero version prefixes** (verified: 0 of 366 routes) | New versioned namespace `/v1`. §7.1 |
| Money | `api-server/src/money.ts` — integer **kobo**, `MAX_SAFE_KOBO`, exact string parsing | Pattern reused, module **not** shared. §4.4 |
| Inbound webhooks | `webhooks/` — `authenticate → log → dedupe → ack → confirm → apply`, `webhook_logs UNIQUE(provider,event_ref)` as mutex | **Pattern reused, reimplemented.** §9.1 |
| Outbound webhooks | **None.** `webhook_queue` has no consumer — it is write-only | Built from scratch. §9.2 |
| Idempotency | `idempotency_keys` — user-scoped, has `in_progress` / `completed` / **`indeterminate`** | Model carried forward. §8 |
| Testing | Vitest. `api-server/src/__tests__/` ~40 suites; `pulsepay-web` has `bundle-separation.test.ts` | Same tooling and conventions |
| Config | `env.ts`, `startup-validation.ts`, `readiness.ts`, `providerDiag.ts` | Same shape, own instance |
| Security | `security.ts`, fail-closed CORS, `admin-isolation.ts`, rate-limit store | Patterns reused |
| Deployment | Railway (customer app + API), Vercel (admin console static) | New services. §11 |

### 2.1 Existing Flutterwave integration — the boundary we must not cross

`artifacts/api-server/src/flutterwave.ts` (517 lines) is **v3**, with a declared narrow scope in its
header: wallet funding by card, and bill payments. It states explicitly that virtual accounts, BVN/NIN,
outbound transfers and statements belong to 9PSB, and that the module never mutates a wallet.
`FlutterwaveAdapter.ts` implements 4 methods; the other 26 throw `UnsupportedOperationError`.

Collect **does not modify any of this.** It builds its own provider client. The consumer integration
stays exactly as it is.

### 2.2 Pre-existing table name collisions to be aware of

Two consumer tables have names that sound like Collect concepts and are **not** to be reused:

- `business_verifications` — consumer-side corporate KYC for 9PSB corporate onboarding. Merchant KYB
  is separate by explicit instruction.
- `idempotency_keys` — consumer, user-scoped. Collect gets its own, business-scoped.

Because Collect lives in a separate Postgres schema, the names may repeat without conflict.

---

## 3. Service and application topology

### 3.1 Backend: one new service

```
@workspace/collect-api          NEW — Express 5 + Drizzle + zod, own Railway service
```

Rationale for a separate service rather than routes in `api-server`:
- Merchant uptime must not be coupled to consumer deploys.
- Merchant traffic must not traverse consumer middleware.
- `api-server` is ~59k lines; a public developer API added there would be unreviewable.
- Independent rate limits, independent blast radius, independent env var set.

**Hard boundary rule:** `collect-api` may never read or write consumer tables. If a consumer-side
capability is ever required, it goes over an authenticated internal HTTP boundary — never a shared
connection to consumer tables.

### 3.2 Domains

| Domain | Surface | Auth |
|---|---|---|
| `api.pulsepay.com.ng/v1` | public developer API | `Authorization: Bearer <secret key>` |
| `business.pulsepay.com.ng` | merchant + developer dashboard | session cookie |
| `pay.pulsepay.com.ng` | customer checkout | none (public, per-payment token) |
| `collect-admin.pulsepay.com.ng` | platform admin (standalone) | staff session + second factor |

Exact hostnames are configuration, not code. See `EXTERNAL-DEPENDENCIES.md` → `DNS-DOMAINS`.

### 3.3 Frontends: three packages, three independent deployments

> **Decided in Phase 3.** The earlier proposal was one package with an `APP_TARGET`
> flag selecting merchant or admin. That is rejected. Each application is its own
> package with its own deployment, and **neither is folded into the consumer app**.

```
@workspace/collect-merchant   merchant + developer platform   business.pulsepay.com.ng
@workspace/collect-admin      platform admin panel            collect-admin.pulsepay.com.ng
@workspace/collect-checkout   public payment page             pay.pulsepay.com.ng
```

Three packages rather than build targets of one, for reasons that are about blast
radius rather than tidiness:

- **A build flag is a single point of failure that lives outside the code.** This
  repository has already been burned by exactly that: a runtime flag stored only in
  a hosting dashboard published the internal admin console on the public customer
  domain (`docs/incident-2026-08-16-portal-swap.md`). Separate packages cannot be
  misconfigured into each other, because there is no configuration to get wrong.
- **The checkout page is public and unauthenticated.** No dashboard code should be
  *capable* of reaching its bundle. Package separation is a stronger guarantee than
  tree-shaking or an entry-point alias.
- **The admin panel is staff-only and cross-tenant.** It is the one surface that
  reads across merchants, and it should not share a dependency graph — or a
  deployment, or a domain, or a cookie — with anything a merchant can reach.
- **They release on different cadences.** A checkout fix must not wait on an admin
  review, and an admin deploy must not risk the page customers pay on.

Shared UI primitives, when they emerge, go in a small `lib/` package that all three
consume. Nothing is shared by being in the same bundle.

---

## 4. Data model

Postgres schema **`collect`**, same database instance. No FK crosses into the consumer schema.

### 4.1 Conventions

- **Money:** stored as **`BIGINT` minor units** in a column suffixed `_minor`, *plus* an explicit
  `currency CHAR(3)` on the same row. Never floating point, and never `NUMERIC`.

  > **Changed during Phase 2.** The original plan was `NUMERIC(20,4)`. That was wrong: four decimal
  > places permit a *fractional minor unit*, and there is no such thing as half a kobo — any value
  > with one is the residue of floating-point arithmetic upstream. `BIGINT` makes that
  > unrepresentable rather than merely discouraged, and its range (~₦92 quadrillion in kobo) is far
  > beyond any real amount. Two invariant tests enforce this across the whole schema: every
  > `*_minor` column is `bigint`, and every table holding one also has a `currency` column. A third
  > asserts no `real`, `double precision` or `money` column exists anywhere.
- **Environment:** every table holding money, credentials or events carries
  `environment collect.environment NOT NULL` (`sandbox` | `production`), enforced in every query path.
- **Tenancy:** every business-owned table carries `business_id NOT NULL`, and **every unique
  constraint is composite on `business_id`**, so one merchant's reference can never collide with or
  reveal another's.
- **Immutability:** `payments`, `ledger_entries`, `webhook_events`, `payment_attempts` are
  append-only. State changes write new rows, never destructive updates.
- **Public IDs:** opaque, non-sequential, prefixed (`pay_`, `bus_`, `txn_`, `evt_`, `key_`), distinct
  from internal primary keys, so IDs are neither guessable nor enumerable.

### 4.2 Entity list mapped to prompt §9

| §9 requirement | Table(s) |
|---|---|
| merchants/workspaces | `businesses` |
| merchant users | `business_users`, `business_invites` |
| roles/permissions | `business_role` enum + `role_permissions` matrix |
| customers | `customers` |
| payment requests | `payments` |
| transactions | `transactions` |
| payment attempts | `payment_attempts` |
| payment references | `payments.reference`, `transactions.pulsepay_reference` |
| currencies | `currencies`, `currency_config` |
| payment methods | `payment_methods`, `provider_capabilities` |
| provider accounts/subaccounts | `provider_accounts` |
| provider transactions | `provider_transactions` |
| fees | `fee_rules`, `transaction_fees` |
| refunds | `refunds` |
| settlements | `settlements` |
| settlement items | `settlement_items` |
| ledger entries | `ledger_accounts`, `ledger_entries`, `ledger_transactions` |
| API keys | `api_keys` |
| webhook endpoints | `webhook_endpoints` |
| webhook events | `webhook_events`, `provider_webhook_events` |
| webhook delivery attempts | `webhook_deliveries` |
| API request logs | `api_logs` |
| audit logs | `audit_logs` |
| environment/test-mode | `environment` enum column on every relevant table |
| configuration/capabilities | `currency_config`, `provider_capabilities`, `platform_config` |

Plus, for merchant onboarding: `business_documents`, `business_directors`, `kyb_requirements`.

### 4.3 Payment vs transaction

Deliberately separate, because §10 requires PulsePay to own its transaction record and §11 requires
attempt history:

- **`payments`** — the merchant's *intent*. Amount, currency, reference, customer, expiry. Immutable.
- **`payment_attempts`** — one row per provider interaction. Append-only. Preserves the full history
  of a retried or re-attempted payment.
- **`transactions`** — PulsePay's authoritative financial record, with lifecycle status, fees, net
  amount, provider references, settlement linkage.
- **`provider_transactions`** — the provider-side reconciliation spine.

**Transaction state is two columns, not one.** Prompt §10 describes the lifecycle as
`Created → Pending → Successful → Awaiting Settlement → Settled`, but settlement progress is
*orthogonal* to payment outcome: a successful payment can be unsettled, settling, settled or flagged,
and a reversal can arrive after settlement. Folding both into a single enum produces a combinatorial
explosion in which illegal states become representable. `status` (`transaction_status`) and
`settlement_status` keep every real state expressible and every illegal one absent, with a check
constraint forbidding `settled` on a transaction that is not `successful`.

**Gross, every fee component, and net are all stored on the transaction.** The consumer platform
records only the net credit and keeps the fee in a separate revenue table, so gross is recoverable
only by joining two tables — which makes fee reconciliation needlessly hard. Not repeated here.

### 4.4 Money module

`collect-api/src/money/` — a new module, **not** shared with `api-server/src/money.ts`.

Two documented reasons (§2 requires this justification):
1. The consumer module is NGN/kobo-specific; §16 requires multi-currency from day one, which needs a
   per-currency minor-unit exponent.
2. Extracting the consumer module into a shared package is explicitly deferred while mobile PR #191
   is active, to avoid conflicts in `artifacts/api-server`.

The consumer module's proven properties are carried over: integer minor units, digit-by-digit string
parsing (never `parseFloat`), an explicit safe-range assertion, half-up rounding in one place, and
comparison helpers rather than ad-hoc `===`. Convergence into one shared package is a tracked future
refactor, recorded in `IMPLEMENTATION-STATUS.md`.

---

## 5. Database mechanics

### 5.1 Tenant isolation — defence in depth

Four independent layers, because §6 and §25 require that a single application bug not become a data
breach:

1. **Request context** carries `business_id`; the data-access layer takes it as a required argument.
   No repository method can query a business-owned table without it.
2. **Composite uniqueness** on `(business_id, …)` throughout.
3. **Postgres Row-Level Security** on every `collect` table, keyed to a per-request
   `SET LOCAL app.business_id`. A missing `WHERE` clause returns zero rows instead of another
   tenant's data.
4. **404, not 403,** for another tenant's resource — a 403 confirms existence.

**Verified empirically in Phase 2 before any of it was relied upon:**

| Finding | Consequence for the design |
|---|---|
| `current_setting('app.business_id', true)` returns the **empty string** when unset, not NULL. A bare `::bigint` cast raises `22P02` and **aborts the transaction**. | Every policy uses `NULLIF(current_setting(...), '')::bigint`, via the single `collect.current_business_id()` function. Unset scope yields NULL, the predicate is NULL, and **zero rows** are visible — fail-closed *and* clean. |
| `USING` alone does not stop a forged INSERT. | Every tenant policy has **both `USING` and `WITH CHECK`**. Without the latter, one merchant can plant rows in another's account; with it, Postgres raises `42501`. |
| `ENABLE ROW LEVEL SECURITY` does not apply to the table owner. | `FORCE ROW LEVEL SECURITY` is also set on every table. |
| A **superuser bypasses RLS even with FORCE**. | The application must not connect as a superuser or the table owner. Enforced operationally by two separate connection strings — see `DB-ROLES` in `EXTERNAL-DEPENDENCIES.md`. |
| `SET LOCAL` does **not** survive `COMMIT`. | Tenant scope cannot leak between requests sharing a pooled connection. Asserted by test. |

**Two database roles, not one:**

| Role | Used by | RLS |
|---|---|---|
| `collect_app` | request handling | enforced; sees only `app.business_id` |
| `collect_service` | webhook ingestion, reconciliation, settlement sync, platform admin | permitted across tenants by an explicit policy |

The service role is granted access through a **visible permissive policy** rather than the
`BYPASSRLS` role attribute, deliberately: `BYPASSRLS` needs superuser to grant and is invisible in
the schema, whereas a policy is reviewable in a migration and greppable in the database. A separate
role is genuinely necessary — an inbound webhook has no tenant context until it has been attributed.

On **platform-owned tables** (`currency_config`, `provider_webhook_events`, `reconciliation_runs`,
…) the tenant role's privileges are **revoked outright** rather than left policy-less. No policy
would give zero rows, which is safe but indistinguishable from "nothing is configured" — so a query
issued under the wrong role would look like a config problem and be debugged in the wrong place.
Revoking makes the same mistake fail immediately with a privilege error naming the table.

Migration 0002 ends with a **guard that fails the migration** if any table in the schema lacks RLS
enabled and forced. It caught a real omission on first run: `schema_migrations`, created by the
runner itself, which is now the one documented exception (privileges revoked instead, because
forcing RLS on it would lock out the migration connection that owns it).

### 5.2 Migrations

Versioned, forward-only SQL migrations under `collect-api/migrations/`, applied by a runner that
records applied versions and refuses to run out of order. Reasons for not using `drizzle-kit push`:
RLS policies, triggers, partial indexes and enum changes are not expressible through push, and a
financial schema needs a reviewable, replayable audit trail.

> **Changed during Phase 2.** The plan was a `lib/db/drizzle.collect.config.ts`. In the event,
> `collect-api` owns its Drizzle definitions and its migrations entirely, and **`lib/db` is not
> touched at all** — not even its `package.json`. That is strictly better: it removes the last
> merge-conflict surface with the active mobile PR, and it makes the "never read consumer tables"
> boundary structural rather than a rule, because `collect-api` does not even depend on
> `@workspace/db`.

The runner guarantees: one transaction per migration; an advisory lock so two booting instances
cannot both apply the same version; **checksum verification** of applied migrations, so editing one
after it has run is an error rather than a silent divergence; and refusal to apply a migration
numbered below one already applied, since its author assumed a schema state that never existed.

The Drizzle table definitions are a typed *view* onto the SQL, not the source of truth. A drift test
compares them against the live catalogue in both directions — a declared column that does not exist,
and a real column that is not declared, are both failures — and also compares every enum's values.

---

## 6. Identity, authentication, authorization

Three distinct surfaces:

| Surface | Principal | Mechanism |
|---|---|---|
| Merchant dashboard | `business_users` | session cookie, bcrypt(12), email verification, TOTP MFA mandatory for `owner`/`finance` |
| Public developer API | server-to-server | `Authorization: Bearer <secret key>` over HTTPS |
| Platform admin | PulsePay staff | separate session + second factor, separate cookie name and path |

`business_users` is a **separate identity store** from consumer `users`. A person may hold both; they
are unrelated records.

### 6.1 Roles

`owner` · `admin` · `developer` · `finance` · `support` · `viewer`

Permissions are a server-side matrix checked by middleware, declared per route. The UI hides what a
role cannot do, but hiding is never the enforcement. A business must always retain at least one
`owner`, enforced by a database trigger.

### 6.2 API key verification path

1. Reject non-HTTPS.
2. Parse `Bearer`; reject malformed **without a database hit**.
3. `SHA-256(pepper ‖ secret)` → indexed lookup `WHERE revoked_at IS NULL`.
4. Timing-safe comparison.
5. Reject if `expires_at` has passed.
6. **Environment gate** — a sandbox key on a production deployment (or the reverse) is rejected
   before any handler runs, and logged as a compliance event.
7. Bind `business_id` + `scopes` + `environment` to the request context.
8. Per-key rate limit.
9. `last_used_at` updated asynchronously, never on the critical path.

Secrets are stored **hashed only**, shown exactly once at creation, and never logged, never in error
messages, never returned by any endpoint. Rotation issues a new key while the old one stays valid
until its `expires_at`, so integrations roll over without downtime. Revocation is immediate.

---

## 7. Public API

### 7.1 Versioning

`/v1/...` from day one. The consumer API has no version prefix (verified: 0 of 366 routes), so this
is a new convention rather than an extension of an existing one — necessary because merchant
integrations cannot be broken later.

### 7.2 Middleware order

```
env guard → HTTPS → API key auth → tenant scope → scope check
  → rate limit → idempotency → zod validation → handler
```

Every stage fails closed. Validation is zod at the edge; queries are parameterised via Drizzle only.

### 7.3 Error taxonomy (§27)

Distinct, non-conflatable classes: `validation_error`, `authentication_error`, `authorization_error`,
`not_found`, `conflict`, `rate_limited`, `provider_error`, `provider_timeout`,
`provider_status_unknown`, `internal_error`.

**`provider_timeout` and `provider_status_unknown` must never render as "payment failed."** An
unknown state is recoverable through provider verification and is surfaced as unknown.

---

## 8. Idempotency

Flutterwave v3 provides **no native idempotency header** (v4 does; see §10). PulsePay therefore owns
idempotency completely, at two layers:

**API layer** — `X-Idempotency-Key` from the merchant, scoped `(business_id, environment, key)`:
- same key + same request fingerprint → stored response replayed verbatim, no second charge
- same key + **different** fingerprint → `409`, so a client bug cannot silently produce the wrong result
- concurrent same-key requests → second blocks on the row lock, then replays
- states: `in_progress` | `completed` | **`indeterminate`**

**`indeterminate` is carried forward deliberately** from the consumer implementation. When a provider
call may or may not have moved money, the key is **not released** — re-running is how you charge
twice. It requires reconciliation, not a retry.

**Provider layer** — a deterministic `tx_ref` derived from the payment, so a repeated submission
reaches the same provider transaction; plus verify-before-retry, never blind re-initiation.

---

## 9. Webhooks

### 9.1 Inbound (Flutterwave → PulsePay)

```
authenticate signature (fail closed)
  → dedupe on UNIQUE(provider, provider_event_id)
    → ACK 200 fast
      → async: call provider verify endpoint
        → compare amount + currency + reference in exact integer minor units
          → transition status ONCE under row lock
            → write ledger entries
              → emit merchant webhook event
```

Non-negotiable invariants, both inherited from the consumer pipeline where they were learned the hard
way:

- **The webhook body is never trusted for value.** Only the provider's verify response is
  authoritative. The consumer implementation deliberately has *no* `?? evt.amount` fallback, because
  that fallback once let an attacker-chosen amount win precisely when the provider's confirmation
  carried none.
- **A customer returning to a redirect URL never marks a payment successful.** `succeeded` is
  reachable only from a provider-verified signal.

An amount mismatch never credits; it raises a compliance event.

**Reference namespacing:** all Collect provider references carry a distinct prefix so that, if
Collect and the consumer app ever share one Flutterwave account, neither can process the other's
events. See `EXTERNAL-DEPENDENCIES.md` → `FLW-ACCOUNT-SEPARATION`.

**Reconciliation sweep:** payments left non-terminal past a threshold are re-verified against the
provider. Any provider/PulsePay disagreement raises a compliance event rather than silently
overwriting. This is mandatory infrastructure, not an optimisation — Flutterwave's own retry budget is
thin (3 attempts, 30-minute intervals, and retries must be enabled on the dashboard).

### 9.2 Outbound (PulsePay → merchant) — entirely new

- Signature: `HMAC-SHA256(endpoint_secret, timestamp ‖ "." ‖ raw_body)`, timestamp sent so merchants
  can reject replays. Documented so merchants can verify it.
- A real worker loop with exponential backoff and full jitter, ~8 attempts over ~24h.
- Success is `2xx`. `410 Gone` disables the endpoint immediately.
- After N consecutive failures the endpoint auto-disables and the merchant is notified.
- Every attempt recorded in `webhook_deliveries`; merchants can inspect payloads and **manually
  replay** from the dashboard.
- Delivery is fully decoupled from the request path: a slow merchant endpoint can never slow a payment.

Note the consumer `webhook_queue` table is **write-only with no consumer** — recovery there relies on
the provider's retries. That model does not transfer outbound, because nobody retries on a merchant's
behalf. This worker is genuinely new code.

---

## 10. Provider abstraction

```
PulsePay Core
  → CollectionProvider        (interface — PulsePay's own domain language)
    → FlutterwaveAdapter       (all Flutterwave-specific logic, incl. API version)
      → Flutterwave v3 client / v4 client
```

No Flutterwave type, field name, status string or endpoint appears outside the adapter. Provider
responses are normalised into PulsePay's domain model before crossing the boundary (§8 of the prompt).

### 10.1 Declared capabilities, never assumed

```ts
type Capability =
  | "charge.card" | "charge.bank_transfer" | "charge.ussd" | "charge.mobile_money"
  | "refund" | "settlement.read" | "payout.bank" | "payment_link"
  | "merchant.collection_subaccount" | "merchant.payout_subaccount"
  | "split.percentage" | "split.flat";

interface CollectionProvider {
  readonly name: string;
  capabilities(): ReadonlySet<Capability>;   // declared; unconfirmed ones are absent
  // ...
}
```

Call sites ask before they act. An unsupported capability yields `501 Not Implemented` naming the
provider requirement — never a silent failure and never a fabricated success.

### 10.2 API version is an adapter-internal detail

Per prompt §7, the platform/multi-merchant model relies on a subaccount structure currently supported
on **v3**. Therefore v3 is where the merchant-structure and payout logic is implemented **for now**.

This reverses an earlier proposal in `docs/discovery/` (PR #26) to build on v4. That earlier document
also asserted v4 lacked refunds, transfers, balances and account resolution; that is **incorrect** —
all four are documented v4 endpoints. What v4 does *not* document is the subaccount/split structure.

Version-specific consequences, isolated inside the adapter:

| | v3 (used now) | v4 |
|---|---|---|
| Auth | static bearer secret key | OAuth2 client-credentials, 10-min tokens |
| Sandbox | **no separate host**; test mode implied by `FLWSECK_TEST-` key prefix | distinct sandbox host |
| Idempotency | **none native** — PulsePay owns it | native `X-Idempotency-Key` |
| Test scenarios | test cards | native scenario-key header |
| Subaccounts / split | **documented** | not documented |

Because v3 has no separate sandbox host, environment isolation (§14) is enforced by PulsePay: an
explicit `COLLECT_APP_ENV`, plus a **hard assertion that the credential's key prefix matches the
declared environment**, failing closed on mismatch. This is stricter than the consumer app, which
merely infers liveness from the prefix.

### 10.3 The merchant-structure fork — designed to be switchable

Prompt §7 and §19 together do not uniquely identify which v3 subaccount product is intended, and the
two are materially different. Both are real, documented, and mutually exclusive in their money flow:

**Model A — Collection subaccounts + split** (`POST /v3/subaccounts` → `RS_…`; `subaccounts[]` on
charge). Flutterwave splits each charge and settles the merchant's share **to the merchant's own bank
account** on the settlement cycle. PulsePay never holds merchant funds. Lightest regulatory posture.

**Model B — Payout subaccounts / "Flutterwave MFB wallets"** (`POST /v3/payout-subaccounts` →
`PSA…`). Each merchant gets an NGN wallet whose response literally reports
`"bank_name": "Flutterwave MFB"`. Funds sit in that wallet; withdrawal to the merchant's bank uses
`POST /v3/transfers` with `debit_subaccount`. Per-merchant balances are readable via
`GET /v3/payout-subaccounts/{ref}/balances`.

§19's phrase *"settled into Flutterwave MFB wallets"* and *"not directly settled to each merchant's
individually designated bank account"* matches **Model B**. But §19 is a statement about settlement
destination, not an instruction naming an endpoint, and Model B's documentation does not describe a
collection settling *directly* into a PSA — funding is via the wallet's virtual account or
wallet-to-wallet from the main F4B account. That implies a possible **Model C**: collect → PulsePay
F4B → wallet-to-wallet into each merchant's PSA → merchant withdrawal.

**Resolution — no guessing, no redesign later.** The schema represents all three without change:

```
collect.provider_accounts
  business_id, environment, provider
  structure  collect.merchant_structure   -- 'collection_subaccount_split'
                                          -- | 'payout_subaccount_wallet'
                                          -- | 'platform_of_record'
  provider_account_ref    text            -- RS_… | PSA… | NULL
  provider_wallet_ref     text            -- barter_id, for PSA funding
  provider_nuban          text            -- PSA virtual account
  split_type, split_value                 -- Model A only
  settlement_bank_code, settlement_account_last4
  status, capability_snapshot jsonb, linked_at, raw jsonb
  UNIQUE (business_id, environment, provider)
```

…and a `MerchantStructureStrategy` interface inside the adapter with one implementation per model,
selected by configuration. **Switching models is a config change plus one strategy class — not a
migration and not a payment-engine redesign.**

Open question recorded as `FLW-MERCHANT-STRUCTURE` in `EXTERNAL-DEPENDENCIES.md`.

### 10.4 Provider facts that must be modelled, not hard-coded

From official v3 documentation, relevant to whichever model is chosen:

- Split payments attract **7.5% VAT on the transaction fee**.
- A **CBN stamp duty of ₦50** applies to transactions above ₦10,000, debited from the settlement amount.
- If a flat split exceeds the settlement amount after stamp duty, **no split occurs** and the entire
  settlement goes to the main account. This edge case must be represented, not assumed away.
- Payout subaccount wallets are **NGN-only** — they cannot carry USD/EUR/GBP. This directly
  constrains §16: multi-currency support cannot route through PSA. Recorded as a capability limit.
- PSA integration documentation states the account must be live for production API calls, while also
  documenting a **test-mode wallet funding simulation** endpoint. Using the provider's own documented
  test facility is not faking; inventing one would be.

Settlement timelines quoted in prompt §19 (instant for bank transfers, T+1 local cards, T+7–T+14
international) are stored as **configuration with provider-reported actuals**, never hard-coded
behaviour, exactly as §19 instructs.

---

## 11. Money movement, fees and ledger

### 11.1 Fees (§18)

`fee_rules` (configuration, versioned) → `transaction_fees` (immutable per-transaction record).
Every transaction records: gross amount, provider fee, PulsePay platform fee, stamp duty / VAT where
applicable, and merchant net — each with explicit currency and a `fee_source`
(`provider_reported` | `platform_calculated`).

Provider-reported fees are **recorded as reported**, never recomputed. All calculation is server-side;
no client value influences a fee. Fee logic lives in one module, never in a frontend component.

### 11.2 Ledger (§20)

Double-entry, append-only, integer minor units, per-merchant accounts. Every entry references its
source transaction and carries entry type, currency, timestamps, merchant ownership and provider
references. **Historical rows are never mutated**; corrections are compensating reversal entries.

Balances are derived from the ledger server-side and never computed on the frontend.

The ledger's role depends on the structure chosen in §10.3 — under Model A it is primarily a
reconciliation and reporting record, whereas under Models B/C it additionally tracks per-merchant
payable balances. In all cases it is authoritative for what PulsePay believes it owes.

### 11.3 Reconciliation (§19)

A scheduled reconciliation compares PulsePay's ledger against provider-reported settlement and
per-merchant balances. Any discrepancy raises a **compliance event that alerts** — it is never
silently corrected. Under Models B/C the invariant is per-merchant, which is materially safer than
reconciling against a single pooled balance.

---

## 12. Currency and payment-method capability (§16, §17)

Never `if (currency === "NGN")`. Resolution is data-driven:

```
currency_config(currency, enabled, minor_unit_exponent, min/max amount)
   ×  provider_capabilities(provider, currency, method, enabled, requires_approval)
   →  effective payment methods offered for a payment
```

Initial production configuration: **NGN enabled; USD, EUR, GBP present in the model and disabled.**
Activating a currency later is a configuration change, and a disabled currency is rejected at the API
edge with a distinct error — proven by tests in Phase 13.

The PSA NGN-only limitation from §10.4 is expressed as a capability row, not a code branch.

---

## 13. Deployment

| Service | Host | Notes |
|---|---|---|
| `collect-api` | Railway (own service) | own env var set; shares the Postgres instance, separate schema |
| `collect-web` (merchant) | static | `APP_TARGET=merchant` |
| `collect-web` (admin) | static | `APP_TARGET=admin` |
| `collect-checkout` | static | own package |

`COLLECT_APP_ENV` ∈ `development` | `sandbox` | `production` — **explicit, validated against an
allow-list at boot, never inferred.** The process refuses to start on an unrecognised value.

Two operational lessons carried in deliberately from this repository's history:

1. **Security gates fail closed.** A `NODE_ENV` of `"production "` — one trailing space — silently
   disabled CORS, cookie `Secure` and HSTS. Environment parsing here trims and validates against an
   explicit allow-list, and refuses to boot otherwise.
2. **A cancelled deploy leaves old code serving.** The health endpoint reports the running commit, so
   "is my fix live?" is answerable.

Health and readiness endpoints report environment, provider auth status, running commit, migration
version, and webhook/queue health — with **no secret values and no leakage of whether a credential is
merely configured** on unauthenticated surfaces.

---

## 14. Testing strategy

Vitest, matching the repository. Layers per §29–§30:

- **Unit** — money arithmetic, fee calculation, currency/capability resolution, payment state
  machine, idempotency semantics, permission matrix, signature generation/verification.
- **Integration** — migrations, RLS enforcement, cross-tenant access attempts, API key auth,
  payment creation, adapter behaviour against a boundary double, webhook processing, reconciliation.
- **End-to-end** — merchant signup → KYB → API key → payment → checkout → provider → webhook →
  verification → ledger → settlement → dashboard.
- **Failure** — duplicate webhook, delayed webhook, invalid signature, provider timeout, provider
  error, verification mismatch, duplicate payment, invalid/disabled currency, revoked key,
  test/live credential mismatch, cross-tenant access, partial provider response, database failure.

### 14.1 Test doubles vs faking production

The line, held strictly:

- Provider test doubles exist **in test scope only**. They are never registered in a runnable server,
  and **no environment variable can activate one** in a deployed process.
- The real adapter is the only provider the server can resolve. Without credentials it raises a named
  configuration error at startup validation and at call time. It never returns a synthetic success.

This follows existing precedent in the repository, where `mock` is a valid `ProviderName` with
deliberately no registered implementation.

### 14.2 Blocked tests are reported, not skipped

Tests that cannot run without an external dependency are tagged with a machine-readable blocker id
(e.g. `BLOCKED:FLW-CRED`) that maps to a row in `EXTERNAL-DEPENDENCIES.md`. The suite prints a
blocked-test summary. **"Blocked" is a reported state, never a silent absence and never a false pass.**

---

## 15. Security (§25)

Per-feature, not bolted on. Beyond the mechanisms already described:

| Threat | Control |
|---|---|
| IDOR / tenant leakage | required `business_id` in the data layer, RLS, opaque IDs, 404-not-403, cross-tenant tests |
| Privilege escalation | server-side permission matrix, middleware-enforced, last-owner trigger |
| API key theft | hash-only storage, shown once, timing-safe compare, instant revocation, rotation with overlap |
| Secret exposure | never logged, never in errors, never in API responses, never in the browser |
| Webhook forgery | signature verification failing closed |
| Replay | inbound dedupe on provider event id; outbound timestamped signatures |
| Duplicate payment / webhook | two-layer idempotency, unique constraints, single locked state transition |
| Amount / currency tampering | server-authoritative only; provider-verified before value |
| Unauthorised refund / settlement action | scope + role checks, audit rows |
| XSS / CSRF | React escaping, CSP, CSRF protection on the cookie surface |
| SQL injection | parameterised Drizzle queries only |
| Rate abuse | per-key and per-IP limits |
| Information disclosure | generic external errors, detail internal only |

Never trusted from the client: merchant identity, amount, currency, fee, transaction status,
settlement status, permissions.

### 15.1 Audit logging (§26)

`audit_logs` records actor (type + id), action, target type + id, before/after, IP, timestamp — for
API key lifecycle, webhook changes, configuration changes, payment and refund actions, settlement
actions, authentication and security events, and privileged admin actions. **Secrets are never
logged.** `api_logs` request/response excerpts are masked.

---

## 16. Platform admin scope

Standalone application. Businesses list, KYB review with approve/reject/suspend, cross-merchant
collections, settlements, disputes, webhook health, integration status, compliance events, system
health.

**Deliberately read-mostly.** Staff can approve onboarding, suspend a business, and inspect. Staff
**cannot** alter a payment's status or amount. Every action writes an audit row.

`can_request_live(business)` is a single server-side function returning the list of unmet
requirements, consumed by **both** the merchant KYB checklist and the admin review screen, so the two
can never disagree.

---

## 17. Decisions already made

| # | Decision | Source |
|---|---|---|
| 1 | Flutterwave is the only provider. 9PSB is **not** in any Collect flow. | owner |
| 2 | No direct Wema/Providus integration. | prompt §5 |
| 3 | Separate backend service; consumer `api-server` untouched. | audit §3.1 |
| 4 | Platform admin is a standalone app with its own domain. | owner (Option C) |
| 5 | Separate `businesses` + `business_users`; no merchant flags on consumer `users`. | audit §1.1 |
| 6 | Separate Postgres schema `collect`; additive only; RLS proven by tests. | owner |
| 7 | Merchant KYB separate from consumer `business_verifications`. | owner |
| 8 | Do **not** extract `money.ts` or the webhook pipeline while mobile PR #191 is active. | owner |
| 9 | Carry forward idempotency incl. `indeterminate`; do not simplify. | owner |
| 10 | Preserve fail-closed security posture. | owner |
| 11 | Build on v3 for merchant structure/payout; keep version inside the adapter. | prompt §7 |
| 12 | Multi-currency model from day one; NGN enabled, USD/EUR/GBP dormant. | prompt §16 |
| 13 | Real outbound webhook worker with retries and idempotency. | owner |
| 14 | Supersede `docs/discovery/` (PR #26); it is stale and partly incorrect. | this document |
| 15 | Money is `BIGINT` minor units + explicit currency, **not** `NUMERIC(20,4)`. | Phase 2 §4.1 |
| 16 | `collect-api` owns its schema and migrations; `lib/db` is never touched. | Phase 2 §5.2 |
| 17 | Two database roles (`collect_app`, `collect_service`); the app never connects as owner or superuser. | Phase 2 §5.1 |
| 18 | Transaction state is two columns (`status` + `settlement_status`), not one exploded enum. | Phase 2 §4.3 |
| 19 | Rates are integer **basis points**, never decimal fractions. | Phase 2 money module |
| 20 | Hand-written SQL migrations with a checksummed runner, not `drizzle-kit push`. | Phase 2 §5.2 |
| 21 | "Customer" in the virtual-account flow means the **merchant**; dynamic VAs are the default, static supported later. | owner |

---

## 18. Reversals from the earlier discovery documents

`docs/discovery/01-*.md` and `02-*.md` on PR #26 are **superseded**. They were written 234 commits
behind `main` and contain three material errors:

1. **"Build on v4."** Reversed: prompt §7 states the platform subaccount structure is v3.
2. **"v4 lacks refunds / transfers / balances / account resolution."** Incorrect — all four are
   documented v4 endpoints.
3. **"No ledger; settlement records are a read-model mirror only."** Reversed: an authoritative
   internal ledger is required by §20, and by the merchant-of-record/wallet money flow.

They also under-reported the size of `api-server` (~25k lines claimed; ~59.4k actual non-test),
which strengthens rather than weakens the case for a separate service.


---

## 19. The payment lifecycle, as built in Phase 5

Sections 8 and 9 describe the intent. This section describes what exists.

### 19.1 Evidence is part of a transition

A transition is not `(from, to)`. It is `(from, to, evidence)`, where evidence comes from a
closed set:

| Evidence | Means | Can it reach a success? |
|---|---|---|
| `merchant_intent` | a merchant or their API key asked | no |
| `provider_accepted` | the provider acknowledged a **request** | no |
| `provider_verified` | a server-to-server verify returned a definite status | **yes** |
| `reconciliation` | the sweep found provider truth we had not seen | **yes** |
| `expiry_sweep` | our clock, on an intent nobody acted on | no — and only to `expired` |
| `admin_action` | a human, with a recorded reason | no |

`provider_accepted` is the one most easily misread. v3 answers `NEW` to a successful
`POST /v3/transfers`, meaning accepted for processing. Reading that as an outcome reports a
payout as paid the instant it is queued.

`admin_action` cannot reach a success or a reversal. That is deliberate: a support tool able
to mark a payment paid is a fraud vector with a friendly UI, and the audit trail it leaves
looks like ordinary support work.

### 19.2 The rules exist in two places on purpose

`src/payments/stateMachine.ts` is where they are authored and read. Migration 0005 repeats
them as `collect.status_transition_rules` plus a trigger.

The duplication buys coverage of the paths the application does not own: a psql session, a
backfill script, an endpoint written by somebody who has not read the module. Each of those
can set a payment to `succeeded` with no provider evidence, and `stateMachine.ts` will never
be consulted.

The cost is drift, and `src/payments/dbRules.test.ts` pays it down: it reads the SQL table out
of a real Postgres and compares it to the TypeScript table edge for edge, in both directions.
A rule only in SQL means the application refuses something the database allows, which is
merely annoying. A rule only in TypeScript means the application permits something the
database will reject at runtime — a 500 on the webhook path, which makes the provider retry
forever.

### 19.3 `expired` is not a terminal state

It reads terminal and is not, because bank transfers arrive late. A payer initiates at 14:59,
the sweep expires the payment at 15:00, the transfer settles at 15:04. The money is in our
account.

If `expired` were terminal, that inflow could never be attached to the payment it belongs to:
it would sit in `unattributed_inflows` while the payer holds a debit and no receipt. So
`expired → succeeded` exists, on authoritative evidence only.

The terminal states are derived from the rule table rather than listed, so adding an edge
cannot leave a hand-maintained list claiming a state is closed when it is not. Today:
payments `{succeeded, cancelled}`, transactions `{cancelled, reversed}`.

### 19.4 Reversal is recorded on the financial record, not on the intent

`payments` is the merchant's intent; `transactions` is the authoritative financial record. A
settled inflow clawed back by the sending bank did happen and was then undone, so the payment
stays `succeeded` and the transaction becomes `reversed`. Recording it as `failed` would be a
false statement, and the ledger needs both facts — the credit and the reversal — not one fact
overwritten.

### 19.5 The five gates

```
1. AUTHENTICATE   delivery signed by the provider              adapter, fails closed
2. DEDUPE         provider's PER-TRANSACTION id                database UNIQUE constraint
3. ACKNOWLEDGE    persist raw body, then answer the provider   engine
4. VERIFY         server-to-server                             the only authority on an amount
5. MATCH          exact agreement, then ONE transition         verification.ts
```

Gate 3 precedes gate 4 deliberately. A provider that is not acknowledged promptly retries, and
retries arriving mid-verify turn one inflow into several concurrent credit attempts. Persisting
first means the acknowledgement never loses information: if the process dies immediately after,
the sweep still finds the delivery.

Gate 2 keys on the provider's per-transaction id, **never** the merchant reference. On a static
virtual account the provider returns the same reference on every inflow, so deduplicating on
that would treat a merchant's second genuine payment as a replay of the first and drop it
silently — money received and never credited, with no error anywhere.

### 19.6 What gate 5 decides

`matchVerifiedCollection` returns one of three things, and only one moves money.

| Outcome | When | Effect |
|---|---|---|
| `credit` | status successful, currency and amount exact, environment agrees | one locked transition |
| `hold` | under/overpaid, currency mismatch, environment mismatch | a row in `payment_discrepancies`; the payment is **left where it is** |
| `reject` | provider declined, or provider still pending | a decline is recorded; a pending payment writes **nothing** |

There is no tolerance parameter. A tolerance is a systematic leak: every payment inside the
band silently loses or gains the difference, it accrues in one party's favour, and nothing
reports it because nothing considers it an error. Amounts are integer minor units, and
`moneyFromProvider` has already refused anything it could not represent exactly.

**Overpayment is held, not trimmed.** Crediting only the expected amount leaves the surplus in
our balance with no record. That is keeping a payer's money, it reconciles against nothing, and
it is invisible because every individual payment looks correct.

**A webhook that disagrees with the verify does not withhold the credit.** It records a
discrepancy. If a disagreement blocked the credit, anyone able to guess a reference could stop
a merchant being paid by sending a wrong-amount delivery. Denial of settlement is a real
attack, and "fail closed" applied to a non-authoritative input creates it.

### 19.7 `indeterminate` is never released

When a provider call may or may not have moved money, the idempotency record is marked
`indeterminate` and the key is held. A retry is told the outcome is unknown and is being
verified — a 202 whose message contains no word implying failure, so it neither tells the
merchant it did not happen nor invites the automatic retry that charges twice.

Three things could release such a key, and all three are blocked:

| Release path | Why it is tempting | How it is blocked |
|---|---|---|
| the TTL reclamation sweep | its whole purpose is deleting expired rows | trigger refuses `DELETE` on an `indeterminate` row |
| a retry with a slightly different body | the fingerprint check would 409 first | `indeterminate` is checked **before** the fingerprint |
| the expiry check in the decision function | the record is stale | `indeterminate` is checked **before** expiry |

The reclamation sweep is the dangerous one. One `DELETE ... WHERE expires_at < now()` without
an extra predicate and the guard is gone, silently, for every key at once.

### 19.8 A success must carry its evidence, structurally

| Constraint | What it prevents |
|---|---|
| `transactions_successful_needs_provider_id` | a row asserting a merchant was paid with nothing identifying the payment at the provider — unreconcilable, and exactly what a manual fix produces |
| `transactions_reversed_needs_timestamp` | a reversal with no date |
| `transactions_failed_needs_reason` | an unexplained failure nobody can answer for |
| `UNIQUE (provider, environment, provider_transaction_id)` | one provider payment credited twice, even if every application dedupe is bypassed |
| `idempotency_keys_completed_has_response` | a record that is neither replayable nor re-executable |
| `idempotency_keys_indeterminate_has_reason` | a held key nobody can resolve |

### 19.9 The engine depends on two ports, not on infrastructure

`processInboundCollection` takes a `CollectionProvider` and a `PaymentStore`. It knows the
order of the gates and what each outcome means, and nothing about Flutterwave or SQL.

`PaymentStore` is deliberately narrow: each method is one thing the engine must be able to do,
so a capability absent from the interface is one the engine does not have. It cannot delete a
delivery or edit an amount.

The repository implementing that port lands in Phase 6. It must set
`app.transition_evidence` inside the same transaction as every status update, or migration
0005 refuses the write.


---

## 20. The HTTP layer, as built in Phase 6

Section 7 describes the intent. This section describes what exists, and the one place it
deviates.

### 20.1 It is not Express, and that was a choice

Express 5 is already a dependency of `artifacts/api-server` and is in the pnpm store, so
this is a deliberate divergence rather than an unavailable dependency.

**The cost is real and should be stated first:** a developer moving between `api-server`
and `collect-api` meets two different HTTP styles. That is a genuine tax on a small team.

Three things bought it.

| Reason | Why it mattered enough |
|---|---|
| The raw body is part of the request type | `InboundWebhookContext` requires `rawBody`, and `FLW-WEBHOOK-SIG` is unresolved — the confirmed scheme may be an HMAC over the exact bytes. `express.json()` consumes the stream, and the usual `verify`-callback workaround is invisible in review. When it breaks, the natural "fix" is to verify against re-serialised JSON, which is a different byte sequence and silently wrong |
| Handlers are functions | `app.handle(request)` needs no port and no supertest. `http/api.test.ts` runs 57 end-to-end cases in about three seconds, which is why they are end-to-end at all |
| The middleware order is a literal array | It is the security boundary. One reviewable list beats `app.use()` calls whose effective order depends on import order and router mounting |

Only `http/server.ts` touches a socket, so putting Express or a different runtime in front
later is an adapter change rather than a rewrite.

### 20.2 The router is deliberately the least clever component

Exact segment matching with `:name` placeholders. No wildcards, no regular expressions,
no optional segments, no nested mounting. Every feature added to a matcher is another way
for a request to reach a handler its author did not expect, and a hand-written router's
characteristic bug is exactly that.

The path is split **before** any percent-decoding, which is what makes the following true:

| Input | Result | Why it matters |
|---|---|---|
| `/v1/payments/a%2F..%2Fb` | rejected | `%2F` cannot create a segment, so this is one parameter containing a slash — refused rather than traversed |
| `/v1/payments/../health` | rejected | traversal segment |
| `/v1/payments/%2e%2e` | rejected | encoded traversal, caught after decoding |
| `/v1/payments/%` | rejected | `decodeURIComponent` throws; unhandled this is a trivially reachable 500 |
| `/v1/payments/abc%00def` | rejected | a NUL truncates strings in several C-backed layers |
| `/v1/payments//events/x` | not found | an empty segment does not satisfy a placeholder |
| `/v1/Payments` | not found | literals are case-sensitive, so a path-based control elsewhere cannot be bypassed by re-casing |

### 20.3 The pipeline order, and why each adjacency

```
transport → authenticate → tenantScope → authorize → rateLimit → idempotency → validate
```

| Adjacency | Reason |
|---|---|
| transport **before** authenticate | A credential sent over plaintext is already disclosed. Refuse without reading it, and without a lookup that would confirm to an observer that it was valid |
| authenticate **before** tenantScope | The actor is where the merchant and environment come from |
| tenantScope **before** authorize | An environment mismatch is a different, more specific answer than a permission denial |
| authorize **before** rateLimit | An unauthorized caller must not be able to consume a merchant's rate budget |
| rateLimit **before** idempotency | A flood must not create idempotency rows |
| idempotency **before** validate | A replay must return the stored response without re-running validation whose rules may since have changed. The caller must get what they got before |

Asserted in `api.test.ts` and checked again inside `buildPipeline`, so a stage added to the
array without being added to `PIPELINE_ORDER` throws at import rather than at request time.

A CORS preflight is answered **before** routing. No route declares `OPTIONS`, so the router
correctly answers 405 — and returning that to a browser fails the preflight and breaks
every frontend. The path must still match a route, so we do not advertise a CORS policy on
endpoints that do not exist.

### 20.4 The environment comes from the credential, never from the request

A sandbox key on a production deployment is rejected at authentication. A
`X-Collect-Environment` header that disagrees with the credential is **rejected rather than
ignored**: a caller who sends it believes it took effect, and silently ignoring it means
they think they are testing against sandbox while writing production data.

### 20.5 CSRF applies to the cookie surface only

A session cookie is an ambient credential — the browser attaches it to any request to this
origin, including one triggered by a page the merchant did not expect. An API key is not
ambient, so requiring a CSRF defence of it would break every server integration for no gain.

The check is an `Origin` allow-list rather than a synchroniser token: `Origin` is set by the
browser and cannot be forged by page script, it is present on every cross-origin
state-changing request, and it needs no server-side token store. A request with a session
cookie, an unsafe method, and either no `Origin` or an unlisted one is refused.

`COLLECT_CORS_ALLOWED_ORIGINS` **fails closed** — unset allows no browser origin — and `*`
is refused outright at configuration time rather than honoured. A wildcard on a credentialed
API that returns payment data is a hole, not a loosening.

### 20.6 Money crosses the API as integer minor units

`{ "amount": 500000, "currency": "NGN" }` is ₦5,000.00.

A JSON number is an IEEE-754 double, so `5000.15` is already not exactly 5000.15 by the time
it arrives, and the error is silent. Integer minor units are exact in every JSON
implementation and are what the ledger stores, so nothing converts in between. The cost is
that integrators multiply by 100 — a documented, testable inconvenience — and the
alternative is unexplainable one-kobo discrepancies in a settlement report.

**A payment's `amount` and its `nextAction.amountToTransfer` are different numbers, on
purpose.** A dynamic virtual account is quoted fee-inclusive by the provider: a ₦5,000
payment is collected as ₦5,102. Checkout must display `amountToTransfer`; showing the
payment amount produces an underpayment, which the provider auto-reverses — so the merchant
sees a failed collection and the payer sees money leave and come back.

### 20.7 What the repository does with scope, and why it is not uniform

| Operation | Scope | Why |
|---|---|---|
| `recordDelivery`, `findPaymentForCollection`, `recordUnattributedInflow`, `markDeliveryProcessed` | service | A webhook has no merchant until it has been attributed. `provider_webhook_events` and `unattributed_inflows` are platform tables with privileges revoked from `collect_app` precisely so this cannot be done from a tenant connection |
| `creditCollection`, `recordDecline`, `recordDiscrepancy` | tenant | Once we know whose money it is, row-level security is the enforcement and a repository bug returns nothing rather than another merchant's payment |

The asymmetry is the point. One "does everything" scope would mean the credit path ran with
cross-tenant privileges it does not need.

`declareEvidence` sets `app.transition_evidence`, `app.actor_type`, `app.actor_id` and
`app.transition_reason` **inside** the transaction `withTenant` opened. These are
transaction-local by construction, so setting them anywhere else does not work — and
`store.test.ts` proves both directions.

### 20.8 Background work is tracked, not floating

`last_used_at` on an API key must not add latency to every authenticated request, and its
failure must never fail a payment. The first version was a bare `void promise`, which meant
the process held an in-flight write nobody awaited: the test suite hung at teardown because
the connection closed under it, and a production shutdown would have dropped the write and
logged an error at every deploy.

`BackgroundTasks.drain()` is awaited on SIGTERM and in tests.

### 20.9 A 500 always logs

`AppDeps.onInternalError` receives the original and the request id the caller was given.
The response body is deliberately generic — a driver error quotes SQL and connection
details, a stack trace names file paths — so without this hook the original would exist
nowhere and a 500 would be undiagnosable.

### 20.10 The known weakness: rate limiting is per process

The default limiter is in-memory, so across N instances the effective limit is N × max.

Shipped anyway, because the alternative is no limit at all until Redis exists, and N × max
is strictly better than unbounded. `RateLimiter` is an interface, so a shared store is a
constructor argument rather than a rewrite. Per-IP limiting for unauthenticated surfaces is
Phase 14, where the brute-force work lives; the webhook path is protected instead by a
signature check that fails closed and a unique constraint that cannot be omitted.


---

## 21. Checkout and sessions, as built in Phase 7

### 21.1 The checkout amount is the fee-inclusive one

The single most consequential display decision on the payer surface. A payment's `amount`
is its face value; the checkout `transfer.amountToTransfer` is what the provider quoted the
payer, which for a dynamic virtual account is fee-inclusive — ₦5,000 collected as ₦5,102.
It comes from `virtual_accounts.expected_amount_minor`, falling back to the payment amount
only when the account carries no quote (a static account has none).

Showing the face value produces an underpayment, and the provider auto-reverses an
underpayment: the merchant sees a failed collection, the payer sees money leave and come
back. `checkout.test.ts` asserts the displayed figure is the fee-inclusive one and that it
differs from the face amount.

### 21.2 Checkout is public and read-only

A payer holds no credential, so `GET /v1/checkout/:paymentId` is unauthenticated and the
random `pay_…` id is the capability — the same model as a hosted-checkout URL. It reads
cross-tenant through `withService` because there is no actor to scope by, and the single
opaque id it looks up is the authorisation. It exposes only a payer's slice — merchant
name, amount, currency, the account to send to — and never an internal id or a provider
reference. It changes nothing: a refresh or a redirect cannot nudge a payment forward,
because `succeeded` comes only from a verified inflow. Once a payment leaves an open state,
`transfer` is null, so a paid checkout cannot show account details that invite a second
payment.

### 21.3 Sessions

The session routes are adapters over Phase 3's `login` and session helpers; the cookie is
the credential, so they carry no RBAC permission and read the cookie directly.

| Property | How |
|---|---|
| Wrong password and locked account are indistinguishable | both return one identical 401; Phase 3 verifies the password even when locked so timing does not leak either |
| A half-authenticated session reads nothing | `/v1/me` returns no permissions until MFA is satisfied |
| The token rotates on MFA completion | `completeMfa` issues a new token; a token observed at the half stage is worthless after |
| MFA codes are single-use | `mfa_last_step` is advanced under a guarded UPDATE, so a raced same code is a replay |
| Logout is effective even if the cookie is ignored | the session is revoked server-side, not merely cleared |
| The cookie is not script-readable | HttpOnly always; Secure outside development; SameSite Lax by default, None for a cross-domain deployment (which forces Secure) |

## 22. Outbound webhooks, as built in Phase 8

### 22.1 Enqueue on the payment transaction, deliver out of band

A payment state change enqueues a `webhook_event` and one pending `webhook_delivery` per
subscribed active endpoint, INSIDE the transaction that made the change (`emitWebhookEvent`
runs on the credit's `withTenant` tx). So there is no credit without an enqueued event and
no event without a credit. Sending is a separate concern: the dispatcher is a scheduled
sweep, out of band, so a slow or dead merchant endpoint can never delay the payment path.
It is the outbound mirror of the expiry sweep.

### 22.2 Signing, and why the timestamp is under the signature

`HMAC-SHA256(secret, "${timestamp}.${body}")`, hex, in an `x-pulsepay-signature` header
that names the scheme version. The timestamp is part of the signed payload, not a separate
editable header, so a merchant who checks it is recent bounds the replay window — a captured
delivery replayed later carries our real HMAC, and only the age reveals it as a replay. We
publish `verifyWebhookSignature` so our own tests run the exact check a merchant runs, and
so the documentation points at code rather than prose. The signing secret is treated like
an API key: shown once at registration, stored encrypted, rotatable.

### 22.3 The delivery lifecycle, one row per attempt

Each attempt is its own `webhook_deliveries` row, so the full history of what we sent and
what the merchant returned is a query. A retry does not mutate the failed attempt; it marks
it `failed` and enqueues the next attempt with a later `next_retry_at`. Backoff is capped
exponential (30s → 6h) with ±20% jitter so a provider-wide blip does not produce
synchronised retry waves. After `MAX_ATTEMPTS` the delivery is `exhausted` rather than
retried forever, because a queue that never lets go fills with one dead endpoint's backlog.
A `410 Gone` is terminal on the first occurrence, because that is the documented "stop
sending" signal.

### 22.4 A dead endpoint is disabled, not retried forever

`consecutive_failures` lives on the endpoint and is reset by any success — so an endpoint
that fails fifteen times in a row is disabled, while one that fails fifteen times across a
year of successes is healthy and left alone. A disabled endpoint's still-pending deliveries
are retired rather than attempted, because there is nothing to deliver to.

### 22.5 A merchant URL is an SSRF vector

The destination is chosen by a merchant, so `assertSafeWebhookUrl` refuses, at registration,
a URL pointing at loopback, RFC 1918, link-local (including the `169.254.169.254` metadata
address), CGNAT, IPv6 ULA, or an internal hostname — and the transport does not follow
redirects, which would otherwise be an SSRF amplifier. The residual is DNS rebinding: a
hostname that resolves to a private address only at send time. That is `WEBHOOK-EGRESS-SSRF`,
addressed by a resolving transport or an egress proxy behind the `WebhookTransport` seam.

### 22.6 Provider-neutral by construction

The event a merchant receives says `payment.succeeded`, carries a PulsePay payment id, an
amount in minor units and a currency, and mentions no provider — not the name, not
`flw_ref`, not a provider transaction id. A provider swap must not change a byte of what a
merchant receives, and `security-invariants.test.ts` enforces that the webhook code names no
provider.


---

## 23. Fees and the ledger, as built in Phase 9

### 23.1 The balance is derived, not stored

There is no balance column anywhere. A merchant's available balance is the sum of their
`merchant_payable` ledger entries — credits (collections) minus debits (future payouts and
refunds). A stored balance can drift from the entries that are supposed to justify it, and
then neither can be trusted; a derived one cannot.

### 23.2 The posting is in the credit transaction, and the database enforces balance

`postCollectionCredit` runs inside the same `withTenant` transaction as the status change
in `creditCollection`. So a credit and its ledger entries commit or roll back together —
there is no window in which a payment is successful but unposted. The double-entry balance
is enforced by the deferred `assert_ledger_balanced` trigger from Phase 2, which sums a
group at commit and refuses it if debits do not equal credits. That is the enforcement;
the application does not re-check it, it relies on it.

The group for a verified collection:

```
Dr provider_clearing      gross − providerFee     (what the provider will settle to us)
Cr platform_fee_revenue   platformFee
Cr merchant_payable       gross − providerFee − platformFee
```

`provider_clearing` is what we expect the provider to actually hand over — gross minus the
provider's own reported fee — so at settlement the sum of these debits is what the
provider's net is checked against.

### 23.3 Two fees, handled differently, and neither invented

| Fee | Source | Rule |
|---|---|---|
| Platform fee | our configured `fee_rules` (basis points, flat, cap, floor) | computed; **zero when no rule applies** — never a guessed rate |
| Provider fee | `verified.providerFee`, the provider's reported figure | used as reported; if the provider reported none, none is posted and the credit is flagged for settlement to reconcile |

This is the concrete meaning of `FLW-LIMITS-FEES` in the ledger: we never compute or assume
a provider fee. The only provider-fee number that enters a merchant's financial record is
one the provider itself reported.

### 23.4 Accounts are per-merchant, for a row-level-security reason

`ledger_accounts`, `ledger_entries` and the rest are tenant tables, so a row with a
NULL `business_id` — a platform-wide account — is invisible to the `collect_app` role that
runs the credit. Rather than run the credit as the service role and lose RLS as a backstop,
every account is per-merchant. A merchant's balance is then a naturally tenant-isolated
query, and platform-wide revenue is a service-role aggregate across merchants, which is an
admin concern rather than something the credit path needs.

## 24. Reconciliation and settlement, as built in Phase 10

### 24.1 Reconciliation detects; it never moves money

The core is a pure classifier, `reconcile()`, that compares what the provider says exists
in a window against what we hold, keyed on the provider transaction id and comparing exact
minor-unit amounts. It produces findings and changes nothing, so it is safe to run
repeatedly and can never itself be the thing that credits or reverses.

| Finding | Meaning |
|---|---|
| `missing_locally` | the provider has a success we have no successful record of — money arrived and was not credited |
| `missing_at_provider` | we hold a success the provider does not confirm — we may have credited something that did not happen |
| `amount_mismatch` | matched id, different amount |
| `reversed` | the provider now reports reversed/failed for something we hold successful |
| `duplicate` | the provider listed one id more than once |

`recordReconciliationRun` persists a `reconciliation_runs` summary and turns each
attributable finding into a `payment_discrepancies` queue item, deduplicated so re-running a
window does not stack copies. Money the provider has that we cannot attribute to a merchant
stays in the run's findings JSON, because a discrepancy row needs a business and there is
none to name — inventing one would be worse than leaving it in the run record.

The live provider listing is read via `listCollections`, which needs credentials, so the
live pull is `[BLOCKED:FLW-CRED]`; the classifier and persistence are proven with an
injected listing.

### 24.2 Settlement is our own bookkeeping, and does not assume structure

Recording a settlement moves our asset from `provider_clearing` to `settled_cash` and
reveals the provider's fee, posting it as an expense:

```
Dr settled_cash          net       (what the provider actually settled)
Dr provider_fee_expense  fee       (the provider's fee, now revealed)
Cr provider_clearing     net + fee
```

It never touches `merchant_payable`: what we owe a merchant was accrued at collection, so a
settlement getting posted wrong cannot misstate a merchant's balance. The figures are the
settlement's own provider-reported values.

Crucially, the movement is posted **only per transaction the settlement discloses membership
for**. A settlement with no disclosed membership is stored — so it is not lost, and a bank
reconciliation can still use it — but nothing is posted or attributed, because attributing a
lump to merchants without the provider telling us how would assume a settlement structure we
have not confirmed (`FLW-SETTLEMENT-APPROVAL`). Real settlement data exists only in live mode,
so the posting shape is exercised with a constructed settlement and the live path is
`[BLOCKED:FLW-SETTLEMENT-APPROVAL]`.


---

## 25. The merchant dashboard, as built in Phase 11

`artifacts/collect-merchant` is the first frontend deployable: React 19 + Vite + wouter,
plain CSS, node-env pure tests (no jsdom/testing-library — the same convention `pulsepay-web`
uses). It is deliberately **not** a heavyweight design-system app; routing plus a small set
of primitives (`ui.tsx`: `Money`, `Card`, `Loaded`, `EmptyState`) is enough to render the
API honestly, and a small dependency surface is a smaller install-and-supply-chain risk.

### 25.1 Three apps, three deployables — still

The merchant dashboard is a separate build from `collect-admin` and `collect-checkout`. It
does not share a bundle or a domain with either. This is not a preference; it is the
response to a real incident where an admin surface became reachable on a customer domain
through a shared single-bundle `APP_TARGET` split. `collect-merchant` builds on its own, and
`COLLECT_API_BASE_URL` is a **required** build-time variable — the build fails without it —
so a bundle can never be produced pointing at the wrong API origin.

### 25.2 Real data only

Every page is a read of a live, tenant-scoped endpoint through `CollectClient`:

| Page | Reads |
|---|---|
| Overview | `GET /v1/balance` (the ledger-derived balance) |
| Payments / Transactions | the tenant-scoped payment and transaction reads |
| Customers | `GET /v1/customers` |
| Payment links | `GET /v1/links` |
| Discrepancies | `GET /v1/discrepancies` (read-only view of the reconciliation queue) |

There is no seeded data and no client-computed statistic. Where a merchant has no data the
page renders an explicit empty state (`EmptyState`), distinct from an error state — a
zero-filled chart that looked like data would be a lie.

### 25.3 The client contract

`CollectClient` (`lib/api.ts`) sends `credentials: "include"` so the HttpOnly session cookie
travels; nothing is kept in JS-readable storage. Two rules make it safe:

1. It **throws `ApiError` on the backend error envelope even when `response.ok`** — some
   error envelopes arrive with a 200-class status, and treating HTTP status alone as success
   would surface an error body as data.
2. A **`202 Accepted` maps to an explicit `isPending`**, never a failure and never a
   success. A provider result that is still indeterminate must render as pending; a refresh
   is a pure read and cannot move it.

### 25.4 Money in the browser

`lib/money.ts` `formatMinor` formats integer minor units for display and is integer-safe;
`parseMajorToMinor` rejects input with more precision than the currency allows. Display is a
dead end — there is no inverse that turns a rendered string back into an amount — and any
amount sent to the API is composed in minor units directly, so a float never enters a money
path even client-side.

### 25.5 Session-aware navigation

`lib/session.ts` derives a view from `GET /v1/me` (and from a login response). A session that
has authenticated a password but not completed MFA is a **half-session**: it is granted no
permissions at all, so `can(...)` is false across the board and the navigation offers
nothing the backend would then refuse. `SignIn.tsx` walks password → MFA challenge →
enrolment, mirroring the backend session contract exactly, and the token rotates on MFA
completion (Phase 7).

---

## 26. The developer dashboard, API keys and documentation, as built in Phase 12

The developer surface is **folded into `collect-merchant`** as its "Developers" and "API
reference" sections rather than shipped as a fourth app. API keys are merchant-owned
resources; the natural place to manage them is the merchant's own authenticated dashboard.
The deployable count stays three: merchant / admin / checkout.

### 26.1 API-key management is session-only

Backend support is `routes/apiKeys.ts`: `POST /v1/api_keys` (create), `GET /v1/api_keys`
(list), `DELETE /v1/api_keys/:keyId` (revoke). All three require `api_keys:write`/`:read`,
and `api_keys:*` is deliberately **not** in the set an API key can hold (Phase 3). So these
routes are reachable only by a signed-in user: the authorize stage refuses `api_keys:*` for
an API-key actor automatically, which means a **leaked secret key cannot mint itself more
keys**. `apiKeys.ts` relies on that guard rather than re-checking it.

Other invariants:

- **The secret is shown exactly once**, in the create response, as `issueApiKey` returns it.
  It is stored hashed with only `last4` retained; a lost key is rotated, not recovered — the
  same contract as a webhook signing secret. `Developers.tsx` surfaces it as copy-now-only.
- **Create is idempotent** (`idempotency: { scope: "api_keys.create" }`), so a double-submit
  does not mint two keys. `DELETE` carries no idempotency scope — it is idempotent by HTTP
  semantics, and the Phase 8 guard exempts DELETE explicitly.
- **Scopes are validated as a subset** of the API-key-permissible set by a zod enum, so a
  dashboard bug cannot request a scope a key may never hold.
- **Revoke resolves the public id inside the tenant scope**, so one merchant cannot revoke
  another's key even by guessing an internal id.

### 26.2 Webhook endpoints

The "Developers" section also manages webhook endpoints over the Phase 8 routes: register
(signing secret shown once, stored encrypted), rotate the secret, and deactivate (never hard
delete). SSRF-unsafe URLs are refused at registration, and a dead endpoint auto-disables —
all enforced server-side; the dashboard only drives it.

### 26.3 The API reference is generated from the implemented API

`lib/apiReference.ts` is a data manifest of the endpoints that actually exist, rendered by
`ApiReference.tsx`. It is not an aspirational spec: an endpoint appears because it is
implemented, and the manifest is what a test asserts against. Documentation that described a
route the server does not serve would be exactly the kind of fabrication the prompt forbids.

### 26.4 Discrepancies over the API

`GET /v1/discrepancies` (`listDiscrepanciesRoute`) exposes the reconciliation queue under
`settlements:read` — a discrepancy is a money-handling concern, so it sits behind the finance
scope. It is read-only: surfacing a discrepancy never resolves it or moves money, preserving
the Phase 10 rule that reconciliation detects and classifies but never settles by itself.


---

## 27. Currency and capability configuration, as built in Phase 13

Which currencies are live, and which payment methods may be attempted, are **configuration
read from the database** — never a constant in the code and never a hard-coded list in the
frontend. The resolver is `payments/capability.ts`.

### 27.1 Two questions, kept separate

- **Is a currency enabled?** `currency_config` answers it. NGN is enabled; USD/EUR/GBP are
  *represented* — present so historical amounts in them stay readable and the schema is
  multi-currency from day one — but `enabled = false`. `assertCurrencyEnabled` reads the
  row, so enabling a currency is an `UPDATE`, not a deploy.
- **May a (provider, environment, currency, method) collection be attempted?**
  `provider_capabilities` answers it. It is the single record of what Flutterwave has
  actually confirmed for our account, and it is **seeded empty**. An unconfirmed capability
  is simply an absent row.

Representation, enablement and provider confirmation are three different facts, and
conflating them is how a system ends up either unable to store a currency it has switched
off or quietly transacting in one a provider never confirmed.

### 27.2 What an absent capability means, by environment

`resolveCollectionCapability` resolves currency enablement first, then the capability:

| `provider_capabilities` row | sandbox | production |
|---|---|---|
| present, `enabled = true` | allowed (confirmed) | allowed (confirmed) |
| present, `enabled = false` | refused (`capability_disabled`) | refused (`capability_disabled`) |
| **absent (unconfirmed)** | **allowed** (unconfirmed) | **refused** (`capability_unconfirmed`) |

Production refuses an unconfirmed capability because moving real money on an assumption
about provider support is exactly what the prompt forbids; enabling it is a confirmed
`provider_capabilities` row once Flutterwave discloses support (`FLW-METHODS` / `FLW-CRED`),
with no engine change. Sandbox permits it so a merchant can integrate against the provider
sandbox — and the adapter's own declared capability (`provider.supports(...)`) still gates
the real account creation, so nothing is faked and no real money is involved. The net
effect: `provider_capabilities` stays empty until a real confirmation exists, and USD/EUR/GBP
become collectable later purely by configuration.

### 27.3 Enforcement is server-side, at more than one gate

`createPayment` calls `assertCollectionAllowed` (currency + capability); payment-link
creation calls `assertCurrencyEnabled`, so a link cannot be created in a currency that can
never be paid. A disabled currency is a 400 (the merchant asked for something not offered);
an unconfirmed or disabled capability is a 501 naming what must be resolved. The database
foreign key to `currency_config` is the final backstop. The frontend reading
`GET /v1/currencies` is a courtesy on top of this, never the enforcement.

### 27.4 The dashboard reads availability

`GET /v1/currencies` (`routes/config.ts`, `payments:read`) returns every represented
currency with its enablement flag and display metadata. `collect-merchant` renders it —
enabled currencies as transactable, disabled ones as "not yet enabled" rather than hidden —
so a currency's availability is a backend fact the UI reflects, not a list it maintains.

---

## 28. Security hardening and audit logging, as built in Phase 14

Security is built per-feature throughout; Phase 14 is the consolidation. Nothing here is a
new security *model* — it is the point at which the audit facility is finally invoked and
the transport gets its brute-force, HSTS and access-log hardening.

### 28.1 The audit trail is invoked, not just present

`recordAudit` and its closed `AuditAction` union were built in Phase 3, redaction and all,
and then nothing called it — a fully-built facility that looked present in review while
recording nothing. `audit/context.ts` `auditFromRequest` closes that: it derives the actor,
tenant, IP, user agent and request id from the `RequestContext`, so a route states only
*what* happened, and dispatches the write on the background queue. Wired into: login
(succeeded / failed / locked-out), MFA (verified / failed / replay / enrolled), logout,
API-key create and revoke, webhook endpoint create/rotate/delete, and payment creation.

Two properties are load-bearing. A **secret never enters the trail** — callers pass only
descriptors, and `redactSecrets` is the safety net (a test asserts the API-key secret
appears in no row). And a **failed login names no business** — it is audited with the
attempted email as the label and `actor_type = system`, so the trail cannot be used to
enumerate accounts any more than the flat 401 can.

### 28.2 Logging never fails the request it describes

Both the audit write and the access-log write go on the background queue and swallow their
own errors to stderr. An audit insert that fails is a reporting gap; a request refused
because logging failed would be a customer-facing outage, which is the worse of the two. In
production the write simply succeeds; the occasional swallowed failure seen at test teardown
is a background write racing a closed in-process database, not a defect.

### 28.3 Brute-force resistance on the auth endpoints

The per-credential limiter (Phase 6) sits after authentication and cannot protect a login,
which has no credential yet. Phase 14 adds a **per-IP limiter on the unauthenticated auth
endpoints** (`/v1/auth/login`, `/v1/auth/mfa`, `.../setup`, `.../confirm`) in the same
`rateLimit` stage. It is deliberately secondary: per-account lockout (Phase 3) is the
primary brake on guessing one password; the IP limiter caps how fast one address can spread
attempts across many accounts. It is **not** applied to the webhook path — those arrive from
a few provider IPs that would collapse into one exhausted bucket — nor to authenticated
calls, which a shared office NAT would otherwise throttle collectively. Like the per-credential
limiter it is per-process (`OPS-RATE-LIMIT-STORE`); the `RateLimiter` interface is the swap
point for a shared store.

### 28.4 HSTS

`transport.ts` sends `Strict-Transport-Security` (one year, `includeSubDomains`, not
preloaded) only where HTTPS is required — production and sandbox. It is withheld in
development so it cannot pin HTTPS onto `localhost` and break local work, the same flag that
governs the plaintext refusal.

### 28.5 The API access log

`http/apiLog.ts` writes one `api_logs` row per request — method, path, status, latency, IP,
the business and API key when known — via the background queue. It complements the audit
trail: `audit_logs` records privileged *actions*, `api_logs` records *traffic*. It is
privacy-conscious by construction: **request bodies and success payloads are never logged**
(both carry amounts and customer detail), and only a *failing* response leaves an excerpt —
its error envelope, run through the same `redactSecrets`. The write is captured at the
outermost point of `handleRequest` from the most-decorated context the pipeline reached, so
it needs no new pipeline stage and adds nothing to the ordered security boundary. Its
`environment` falls back to the deployment's own when a request established no tenant, so an
unauthenticated 401 — exactly the row an incident review wants — is still recorded.


---

## 29. The end-to-end test architecture, as built in Phase 15

The per-layer suites were already thorough — 948 tests before this phase. Phase 15 exists because
thoroughness per layer is not the same property as correctness across layers, and the two defects
it found had each survived six phases of layer-local tests that were all passing.

### 29.1 The organising principle: assert money, ledger and view together

Each E2E test ends by asking the same question from three directions at once: what does the
*transaction* say, what does the *ledger* say, and what does the *merchant* see. A discrepancy
between any two is a defect, and neither of the Phase 15 defects was visible from one direction
alone:

- The transaction recorded the amount the merchant **requested**; the ledger recorded the amount
  actually **collected**. Each was internally consistent. Comparing them is what exposed it.
- The merchant's transaction list reported `netAmount: 0` while the balance endpoint reported the
  correct figure. Both read the database faithfully — from different columns.

### 29.2 Three suites, three questions

| Suite | Question it answers |
|---|---|
| `e2e-financial-flow.test.ts` | Does the whole chain work, and do all three views agree? |
| `e2e-failure-modes.test.ts` | When something fails, does the money survive untouched? |
| `e2e-reconciliation-settlement.test.ts` | Do detection and settlement stay out of the money? |

They run over the real HTTP pipeline (`app.handle`) against real Postgres (PGlite, in-process), so
authentication, tenant scope, authorization, rate limiting, idempotency and validation all execute
as they do in production. The only double is the `CollectionProvider`, which is the boundary the
whole architecture exists to keep replaceable.

### 29.3 The consistency sweeps

Five assertions run *after* every provoked failure, over the entire database rather than one row:

1. No ledger group is unbalanced.
2. No ledger group mixes currencies.
3. No merchant payable is negative.
4. No `successful` transaction lacks a collection posting.
5. An unbalanced posting is refused **at COMMIT, by the database**, asserted against the database's
   own message rather than an application check.

Each sweep also asserts it is non-vacuous — a sweep over an empty table passes trivially and proves
nothing, which is its own failure mode.

### 29.4 What the failure suite deliberately provokes

Duplicate provider events (the same event id, and a *different* id for an already-credited
payment); a provider-reported decline; an indeterminate verification; a verify call that errors;
under-payment, over-payment and currency mismatch; an unauthenticated delivery; a malformed body; an
unattributable inflow; idempotent replay, fingerprint conflict, and a held `indeterminate` key; and
four authorization boundaries including a revoked key. Every one asserts zero ledger movement.

### 29.5 Blocked paths are declared, not skipped quietly

The three live-provider E2E paths use the same `blockedTest` harness as the rest of the suite, with
their bodies written out, and the file carries an **active** reporting test — because Vitest skips a
file whose every test is skipped, hooks included, so a suite made only of blocked tests would report
nothing exactly when reporting matters most.


---

## 30. Frontend topology, as built in the Enterprise UI/UX phase

Design detail lives in `DESIGN-SYSTEM.md`. What belongs here is the *architecture*: how four packages
produce three deployables without letting them share a bundle or drift apart.

### 30.1 Four packages, three artifacts

```
artifacts/collect-ui         design system — SOURCE ONLY, no build, no artifact
   │  exports: "." → src/index.ts · ./tokens.css · ./base.css · ./components.css
   ├──> artifacts/collect-merchant   → its own bundle   (port 3100)
   ├──> artifacts/collect-checkout   → its own bundle   (port 3200)
   └──> artifacts/collect-admin      → its own bundle   (port 3300)
```

`collect-ui` has no build step and produces no artifact of its own. Each app compiles the source into
its bundle, so the three remain physically separate applications — separate packages, separate
bundles, separate domains — while sharing one design language. This is the resolution of a genuine
tension: the three-deployable rule exists because an admin console once became reachable on a customer
domain, and three hand-maintained stylesheets is how a product stops looking like one product.

`artifacts/*` is already a pnpm workspace glob, so this required no change to `pnpm-workspace.yaml`,
and nothing was added to `tsconfig.base.json`.

### 30.2 The dual-React hazard, and why `dedupe` is not optional

A linked workspace package that carries its own React for type-checking can be resolved twice by the
bundler — once from the app's `node_modules` and once from the package's. Two React copies mean two
hook dispatchers, and every component in the design system throws "invalid hook call" at runtime while
the build succeeds silently.

Every app therefore sets `resolve.dedupe: ["react", "react-dom"]`. It was verified rather than
trusted: both packages resolve to the identical pnpm store path, and `collect-ui` is a symlink rather
than a copy.

### 30.3 Configuration posture, identical across all three

Each app requires `COLLECT_API_BASE_URL` **at build time** and refuses to build without it, so a
bundle can never ship pointing at the wrong API. In development a Vite `/api` proxy makes the app and
the API same-origin, which keeps the session cookie first-party and lets `SameSite=Lax` work. No app
embeds a secret; the dashboard authenticates with the HttpOnly session cookie, checkout sends no
credentials at all, and the admin console has no credential to send yet.

### 30.4 Where money is formatted

Exactly one place: `collect-ui/src/lib/money.ts`. All three apps render amounts through the `Money`
primitive, which reads that module — so a figure in the dashboard and the same figure at checkout
cannot disagree about rounding or grouping. `Intl.NumberFormat` appears nowhere else in the frontend,
which a grep confirms.

The module deliberately offers **no inverse**, and a test asserts its exported surface to keep it that
way: display is a dead end, so a grouped, rounded string can never re-enter arithmetic. The one place
a typed amount must become minor units — a merchant filling in a form — lives in
`collect-merchant/src/lib/money.ts` as `parseMajorToMinor`, which validates rather than rounds and
returns `null` on excess precision.

### 30.5 The admin console's relationship to the API

It has none yet, and that is recorded in code rather than in a comment. `collect-admin/src/lib/
surfaces.ts` is a manifest of seven surfaces, each declaring the endpoint, actor kind and provider
confirmation it needs; all seven are `awaiting_backend` because the pipeline has no platform-staff
actor and no cross-tenant read exists. Its test suite enforces the honesty — a surface cannot claim
availability without naming an endpoint — so the console cannot begin displaying empty screens as
though they were real platform data.

That is the same discipline the backend applied to Flutterwave: a dependency that is absent is
declared and reported, never simulated.

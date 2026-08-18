# PulsePay Payment Collection — Handoff

**Written for a coding agent or engineer taking over with no prior context.** Read this file first,
then `ARCHITECTURE.md`, then `EXTERNAL-DEPENDENCIES.md`, then `IMPLEMENTATION-STATUS.md`.

**Position at handoff:** Phases 1–16 complete. The integration/E2E + failure-testing gate has
PASSED and the full requirements audit is in `REQUIREMENTS-AUDIT.md`. Phase 15 found and fixed
**two real defects** — read `REQUIREMENTS-AUDIT.md` §6 before touching the credit path.
**Next: the Enterprise UI/UX design phase** for `collect-merchant`, `collect-checkout` and
`collect-admin`.

Earlier position, for continuity: Phases 1–14 complete. The backend (`collect-api`) provides the full
collection engine — provider abstraction, DB-enforced payment lifecycle, HTTP/API layer, checkout,
webhooks, double-entry ledger, reconciliation and settlement — plus currency/capability
configuration and the security/audit hardening (audit trail wired into every privileged action,
per-IP auth brute-force limiting, HSTS, an `api_logs` access log). The first frontend deployable,
the merchant dashboard (`collect-merchant`), carries the developer surface (API keys, webhook
endpoints, API reference) and reads currency availability from the backend.
**Backend: 998 tests passing across 52 files, 17 reported-blocked, 0 failing.
Frontend: 178 passing (collect-ui 95, collect-merchant 41, collect-checkout 29, collect-admin 13).
Typecheck clean across all packages; all three apps build independently.**

**The Enterprise UI/UX design phase is also complete** — a shared design system (`collect-ui`) and
all three deployables. Read `DESIGN-SYSTEM.md` before touching any frontend.

## 0. Running it

```bash
# Node is not on the default PATH in this sandbox.
export PATH="/root/.nvm/versions/node/v22.23.2/bin:$PATH"

cd /path/to/PulsePay
pnpm install

pnpm --filter @workspace/collect-api run typecheck
pnpm --filter @workspace/collect-api run test      # 998 pass, 17 reported blocked

# The merchant dashboard (separate deployable):
pnpm --filter @workspace/collect-merchant run typecheck
pnpm --filter @workspace/collect-merchant run test          # 41 pass
COLLECT_API_BASE_URL=https://collect-api.example.com \
  pnpm --filter @workspace/collect-merchant run build       # build requires the API base URL

# Against a real database:
export COLLECT_APP_ENV=development
export COLLECT_DATABASE_URL=postgres://…          # MUST be collect_app, not the owner
pnpm --filter @workspace/collect-api run db:migrate
pnpm --filter @workspace/collect-api run db:status
```

The test suite needs no database: it runs real Postgres in-process via PGlite.

---

## 1. Read this before touching anything

### 1.1 Another agent is working in this repository

An agent is actively building the **PulsePay mobile app** (`artifacts/pulsepay-mobile`), open PR #191
`feat/mobile-ios-parity-foundation`. That PR also touches `artifacts/api-server/src/` (a `deepLinks`
module) and `.kiro/steering/`.

**Rules:**
- Never modify `artifacts/pulsepay-mobile/**`.
- Avoid modifying `artifacts/api-server/**`. Collect is a **new service**; it does not need to.
- Do **not** extract `api-server/src/money.ts` into a shared package. Do **not** extract the webhook
  pipeline. Both are explicitly deferred by owner instruction until PR #191 merges.
- Adding workspace packages touches `pnpm-lock.yaml`, `pnpm-workspace.yaml` and `tsconfig.base.json`.
  Batch those additions into as few commits as possible and **rebase rather than merge**.
- `lib/db/src/schema/index.ts` is deliberately **not** edited. Collect registers its schema through a
  separate `lib/db/drizzle.collect.config.ts`, removing that conflict surface.
- Namespace any steering files as `collect-*.md`.

### 1.2 This product is not the consumer banking app — and that is now enforced

`artifacts/api-server` + `artifacts/pulsepay-web` + `artifacts/pulsepay-mobile` are the **consumer
neobank**. Collect is a separate operational product belonging to the same company. It is **not** a
feature, module or tab of the consumer app.

**Hard rules, per explicit owner instruction:**

- The consumer application contains **no** Collect screens, navigation, staff tools,
  merchant-management, settlement/reconciliation tooling or admin functionality — not even a link.
- **No imports cross the boundary in either direction**, and no package depends on the other product.
  Collect carries its own money module and webhook pipeline rather than reaching across; that
  duplication is a tracked convergence, not something to fix by coupling.
- The consumer app never reads or writes the `collect` schema.
- `collect-merchant`, `collect-checkout` and `collect-admin` stay **independently deployable** — own
  package, bundle, routes, permissions, staff roles, navigation, port, domain and lifecycle. Never an
  `APP_TARGET`-style flag building several apps from one package; that pattern already put an admin
  console on a customer domain here.
- **Never add a Collect service to `railway.toml` or `vercel.json`.** Those deploy the consumer
  product. Collect's configuration is `DEPLOYMENT.md`, in separate projects.

**What sharing is permitted:** the pnpm workspace and its catalogue, and `@workspace/collect-ui`
*among the three Collect apps only*. Shared infrastructure is not permission to merge the products,
and not for convenience.

**The database is decided: Collect has its OWN PostgreSQL in its own Railway project** (approved
2026-08-18). Railway's private network is scoped to a single project, so a separate Collect project
cannot privately reach a database in the consumer project — sharing would have meant exposing the
consumer's banking database over a public TCP proxy. So the two products share **no database
instance**: the consumer PostgreSQL is not shared, not proxied and not reconfigured, and Collect's is
reachable over private networking only. Collect's `collect` schema, `collect_app` least-privilege role
and RLS sit on that dedicated instance. Reasoning: `DATABASE-ARCHITECTURE-DECISION.md`.

One operational consequence to know before deploying: a private-only database does not resolve from a
laptop, so **migrations run inside Railway** as a pre-deploy command, not from a checkout —
`RAILWAY-SETUP.md` §5.

**Enforced by `collect-api/src/__tests__/product-separation.test.ts`** — tests that fail the build if
the boundary is crossed, including one asserting the guard is not vacuous, and a section requiring each
Collect service to carry its own deployment configuration. If it fails, fix the crossing, not the test.
The rule is also recorded as always-on steering in `.kiro/steering/collect-product-separation.md`.

### 1.3 The earlier discovery documents are superseded

`docs/discovery/01-payment-collection-discovery.md` and `02-architecture-schema-auth-design.md` exist
on unmerged PR #26. They were written 234 commits behind `main` and are **wrong in three material
ways** (build-on-v4, "v4 lacks refunds/transfers/balances", and "no ledger"). Do not implement from
them. `ARCHITECTURE.md` §18 records the corrections.

---

## 2. Non-negotiable invariants

Violating any of these is a defect regardless of whether tests pass.

1. **A webhook is never trusted for value.** Only the provider's verification response is
   authoritative. There is deliberately **no** `?? webhookAmount` fallback. This exact fallback caused
   a real incident in the consumer app: it let an attacker-chosen amount win precisely when the
   provider's confirmation carried none.
2. **A customer returning to a redirect URL never marks a payment successful.** `succeeded` is
   reachable only from a provider-verified signal.
3. **Amount comparison is exact integer minor units**, never floating point. A mismatch never credits;
   it raises a compliance event.
4. **`indeterminate` idempotency keys are never released.** When a provider call may or may not have
   moved money, re-running is how you charge twice. It requires reconciliation, not a retry.
5. **Security gates fail closed.** A `NODE_ENV` of `"production "` — one trailing space — once silently
   disabled CORS, cookie `Secure` and HSTS in this repository. Environment values are trimmed and
   validated against an explicit allow-list, and the process refuses to boot otherwise.
6. **Historical financial rows are never mutated.** Corrections are compensating reversal entries.
7. **Tenant scope is a required argument in the data layer**, backed by RLS. `business_id` is never
   optional and never taken from a client-supplied value.
8. **No synthetic provider success, ever.** Missing credentials produce a named configuration error,
   not a fake success. Test doubles exist in test scope only and cannot be activated by any
   environment variable in a deployed process.
9. **Secrets are never logged, never in error messages, never in API responses, never in the browser.**
10. **A test is never marked passing when its dependency is missing.** It is tagged
    `BLOCKED:<id>` and reported in the blocked summary.
11. **No human can mark a payment succeeded.** Support may cancel, may fail, may annotate.
    A support tool that can mark a payment paid is a fraud vector with a friendly UI: it
    needs no provider compromise, the audit trail looks like ordinary support work, and the
    money it credits does not exist. Enforced in `stateMachine.ts` **and** in migration 0005.
12. **A non-authoritative disagreement must not withhold a credit.** A webhook whose amount
    contradicts the verify records a discrepancy; it does not block the payment. Blocking
    would let anyone able to send an authenticated-looking delivery stop a merchant being
    paid — "fail closed" applied to the wrong input builds a denial-of-settlement attack.
13. **A status change must state what justifies it.** `SET LOCAL app.transition_evidence`
    inside the same transaction, or the database refuses the write. This is what stops the
    3am `UPDATE ... SET status = 'succeeded'` in a psql session.
14. **An unauthenticated webhook delivery is never acknowledged.** A 401 keeps the
    provider retrying, which is what lets a real payment through once a misconfigured
    secret is fixed. Acknowledging would discard a genuine inflow permanently.
15. **Every route that can move money declares an idempotency scope.** Enforced by
    `security-invariants.test.ts`, because the failure mode is a new POST route that
    passes every test and charges twice on the first client retry.
16. **The raw request body is never re-serialised for signature verification.**
    `JSON.stringify(parsedBody)` is a different byte sequence. This applies to OUTBOUND
    webhooks too: we sign the exact bytes we send.
17. **Checkout displays the fee-inclusive `amountToTransfer`, never `payment.amount`.**
    A dynamic virtual account is quoted fee-inclusive; showing the face value underpays and
    the provider auto-reverses it.
18. **A webhook is enqueued in the same transaction as the state change it reports**, so a
    credit and its notification commit or roll back together.
19. **A merchant-supplied URL is treated as an SSRF vector.** Internal and reserved
    addresses are refused at registration, and redirects are not followed.

---

## 3. Where things will live

Nothing here exists yet. This is the agreed target layout.

```
artifacts/
  collect-api/                      NEW backend service
    migrations/                     versioned forward-only SQL
    src/
      config/                       env parsing, allow-list validation, fail-closed boot
      money/                        multi-currency integer minor units  (see ARCHITECTURE §4.4)
      db/                           Drizzle client, tenant-scoped repositories, RLS session setup
      auth/                         business_users sessions, MFA, API key verification
      rbac/                         permission matrix, route guards
      idempotency/                  two-layer; includes `indeterminate`
      payments/                     payment engine, state machine, transaction lifecycle
      fees/                         fee engine
      ledger/                       double-entry ledger
      settlement/                   settlement read + reconciliation + sandbox simulator
      capabilities/                 currency × provider × method resolution
      providers/
        CollectionProvider.ts       PulsePay's own interface — no Flutterwave types
        flutterwave/
          v3/                       v3 client (current merchant structure + payouts)
          v4/                       reserved; v4 client if/when adopted
          strategies/               MerchantStructureStrategy implementations (A / B / C)
          egress/                   payout transport boundary  (FLW-EGRESS-IP)
      webhooks/
        inbound/                    authenticate → dedupe → ack → verify → apply
        outbound/                   signing, worker, retries, dead-letter, replay
      api/v1/                       public merchant API
      admin/                        platform admin API
      observability/                structured logs, correlation IDs, masking
      __tests__/
  collect-web/                      NEW  APP_TARGET ∈ { merchant | admin }
  collect-checkout/                 NEW  public payment page (separate package deliberately)
lib/
  db/drizzle.collect.config.ts      NEW  scopes drizzle-kit to the collect schema
docs/payment-collection/            these documents
```

---

## 4. What Phase 2 built

```
artifacts/collect-api/
  migrations/
    0001_collect_schema.sql     37 tables, 30 enums, triggers, seed configuration
    0002_collect_rls.sql        roles, policies, and a guard that fails on an unprotected table
  src/
    config/env.ts               fail-closed environment parsing
    money/                      multi-currency exact arithmetic (49 tests)
    db/
      ids.ts                    opaque prefixed public ids (13 tests)
      migrations/               checksummed forward-only runner (10 tests)
      schema/                   Drizzle view onto the SQL + drift test (5 tests)
      cli/                      db:migrate, db:status
    __tests__/
      support/database.ts       PGlite harness with asTenant / asService
      support/blocked.ts        blocked-test registry and reporting
      tenant-isolation.test.ts  the cross-tenant security proof (17 tests)
      schema-invariants.test.ts schema-wide sweeps (16 tests)
      schema-constraints.test.ts constraints and triggers (33 tests)
      blocked-by-provider.test.ts 7 blocked, 1 reporting
```

### Five things about this schema that are load-bearing

1. **Money is `BIGINT` minor units plus an explicit `currency`.** Never `NUMERIC`, never float. A
   fractional minor unit is always the residue of float arithmetic upstream, so it is made
   unrepresentable. Three invariant tests sweep the whole schema for violations.
2. **RLS is enforced with two roles.** `collect_app` is tenant-scoped; `collect_service` spans tenants
   for webhook ingestion and reconciliation. **The application must not connect as the database owner
   or a superuser** — RLS does not apply to them even with FORCE. See `DB-ROLES`.
3. **Policies use `NULLIF(current_setting('app.business_id', true), '')::bigint`.** A bare cast raises
   `22P02` and aborts the transaction when scope is unset; the NULLIF form yields zero rows instead.
4. **Every tenant policy has `WITH CHECK`, not just `USING`.** `USING` alone permits a forged
   cross-tenant INSERT.
5. **Financial history is append-only by trigger**, and the ledger's balance rule is a deferred
   constraint trigger, so a multi-line group is validated once at commit.

## 4a. What Phase 3 added

```
migrations/
  0003_collect_auth.sql        sessions, single-use tokens, recovery codes,
                               collect.assert_rls_coverage()
  0004_collect_environment_rls.sql
                               environment as a second RLS dimension
src/
  config/env.ts                (Phase 2) fail-closed environment parsing
  crypto/secrets.ts            AES-256-GCM with context binding; token hashing
  auth/
    base32.ts                  RFC 4648
    totp.ts                    RFC 6238, verified against the official vectors
    password.ts                bcrypt(base64(sha256(pw)), 12) + policy + lockout
    apiKeys.ts                 issuance, verification, revocation
    sessions.ts                sessions, MFA gating, token rotation
    login.ts                   login incl. one-email-many-merchants
  rbac/permissions.ts          role matrix, API scopes, authorization decisions
  onboarding/liveReadiness.ts  can_request_live()
  audit/log.ts                 audit rows with defensive redaction
  http/errors.ts               the error taxonomy
  db/
    client.ts                  withTenant / withService
    connection.ts              pg pool + superuser refusal at startup
```

### Six things in Phase 3 that are load-bearing

1. **Environment is an RLS dimension, not a `WHERE` clause.** Migration 0004 adds
   `environment = collect.current_environment()` to every tenant policy on a table that
   has the column, and `IS NULL OR =` where the column is nullable. A scope that names a
   business but not an environment sees **nothing** on those tables. Both session
   variables must be set; `withTenant` does it and requires both.
2. **`bcrypt(base64(sha256(password)), 12)` cannot be changed casually.** Plain bcrypt
   ignores bytes past 72 and truncates at NUL. Changing the scheme needs a
   rehash-on-login migration, not an edit.
3. **The session token is rotated when the second factor is satisfied.** A session id
   surviving privilege elevation is session fixation.
4. **`mfa_last_step` makes each TOTP code single-use.** Without it a code is replayable
   for its whole window plus the skew allowance.
5. **API key verification checks shape and environment before any query.** Scanner
   traffic costs nothing, and the common integration mistake gets a precise answer.
6. **The permission matrix is read with the service role.** The tenant role has no
   privilege on `role_permissions`, so a wrong-role read fails loudly instead of
   returning an empty set that reads as "this role can do nothing".

## 4b. What Phase 4 added

`providers/` — PulsePay's provider interface and a Flutterwave v3 adapter behind it.

| File | What it is |
|---|---|
| `providers/CollectionProvider.ts` | the interface the platform depends on. No Flutterwave anything |
| `providers/types.ts` | `ProviderResult` union, `Capability` list, domain DTOs |
| `providers/registry.ts` | the ONLY place a concrete provider is chosen |
| `providers/flutterwave/FlutterwaveProvider.ts` | the adapter, plus `UnconfiguredFlutterwaveProvider` |
| `providers/flutterwave/v3/endpoints.ts` | endpoint inventory, each with a `provenance` field |
| `providers/flutterwave/v3/client.ts` | HTTP, error classification, request `semantics` |
| `providers/flutterwave/v3/normalise.ts` | the only file allowed to know Flutterwave's field names |
| `providers/flutterwave/strategies/` | one per candidate merchant structure |
| `providers/flutterwave/egress/transport.ts` | the payout egress boundary |
| `config/flutterwave.ts` | `COLLECT_FLW_*` parsing and the key/environment assertion |

**Built on v3, not v4.** v4 is better in several ways — OAuth, a separate sandbox host,
native idempotency keys — but has no documented subaccount products, and the platform
model this product needs is v3-only. The version is confined to the adapter directory.

## 4c. What Phase 5 added

`payments/` — the lifecycle, and migration 0005, which enforces it in the database.

| File | What it is |
|---|---|
| `payments/stateMachine.ts` | the rule table: (from, to, **evidence**). Pure |
| `payments/verification.ts` | the five gates. Pure |
| `payments/idempotency.ts` | decision function; `indeterminate` is never released |
| `payments/engine.ts` | gate ORDER, over a `CollectionProvider` and a `PaymentStore` port |
| `migrations/0005_collect_payment_engine.sql` | the same rules as a table + trigger, `payment_discrepancies`, idempotency guards |

### The five gates, in order

```
1. AUTHENTICATE   delivery is signed by the provider          adapter
2. DEDUPE         on the provider's PER-TRANSACTION id        database constraint
3. ACKNOWLEDGE    persist raw, then answer 200                engine
4. VERIFY         server-to-server; the only authority        engine
5. MATCH          exact agreement, then ONE transition        verification.ts
```

Gate 3 sits before gate 4 deliberately. A provider that is not acknowledged retries, and
retries arriving mid-verify turn one inflow into several concurrent credit attempts.

### Six things in Phases 4–5 that are load-bearing

1. **Only the registry imports the adapter.** `security-invariants.test.ts` enforces it.
   A second provider is a new directory, not an edit to the engine.
2. **No default merchant structure.** Unset ⇒ a provider that refuses every call. The
   choice decides whether PulsePay holds merchant funds.
3. **The state machine exists twice, and the drift is tested.** TypeScript for reading,
   SQL for enforcing. `payments/dbRules.test.ts` compares them edge for edge.
4. **A status change must declare its evidence.** `SET LOCAL app.transition_evidence`
   before the `UPDATE`, or the trigger refuses. Only `provider_verified` and
   `reconciliation` reach a success — not an admin, not a merchant, not the clock.
5. **The transition audit trail is written by the trigger,** so it cannot have gaps.
6. **A `transaction` cannot be `successful` without a `provider_transaction_id`.** The
   verified-signal rule as a CHECK constraint. There is also a UNIQUE on that column, so
   one provider payment cannot be credited twice even if every application check is bypassed.

---

## 4d. What Phase 6 added

The HTTP layer, the repository behind the engine port, and the expiry worker.

| File | What it is |
|---|---|
| `http/request.ts` | `CollectRequest` / `HttpResponse`. **`rawBody` is part of the type** |
| `http/router.ts` | exact-segment matcher with `:param`. No regex, no wildcards |
| `http/pipeline.ts` | the runner, `AppDeps`, security headers, error mapping, `BackgroundTasks` |
| `http/middleware/index.ts` | **`PIPELINE_ORDER`** — the order as one literal list |
| `http/middleware/transport.ts` | HTTPS, CORS, CSRF for the cookie surface |
| `http/middleware/authenticate.ts` | API key **or** session → `Actor`. Never both |
| `http/middleware/authorize.ts` | tenant scope, then the route's declared permission |
| `http/middleware/rateLimit.ts` | per-credential, in-memory (see the limitation below) |
| `http/middleware/idempotency.ts` | the only writer of `idempotency_keys` |
| `http/middleware/validate.ts` | zod at the edge, `.strict()` |
| `http/server.ts` | the `node:http` adapter. The only file that touches a socket |
| `routes/` | the route table, payments, transactions, webhooks, health |
| `payments/store.ts` | the `PaymentStore` implementation and `transitionWith` |
| `payments/collection.ts` | creating and reading a payment |
| `workers/expirySweep.ts` | the sweep loop |
| `app.ts` / `main.ts` | assembly, and the process entrypoint |

### Why this is not Express, and what that costs

Express 5 is in this monorepo and `artifacts/api-server` uses it, so the divergence is a
choice. **The cost is real: two HTTP styles in one repository.** Three things bought it.

1. **The raw body cannot go missing.** `InboundWebhookContext` requires `rawBody`, and
   `FLW-WEBHOOK-SIG` is still open — the confirmed scheme may be an HMAC over the exact
   bytes. `express.json()` consumes the stream; the usual workaround is a `verify`
   callback that stashes the buffer, which works and is invisible in review. The day
   somebody adds a second body parser, `rawBody` becomes `undefined` and the likely
   "fix" is to verify against re-serialised JSON — different bytes, silently wrong.
2. **Handlers are functions.** `app.handle(request)` in a test: no port, no supertest.
   `api.test.ts` runs 57 end-to-end cases in about three seconds.
3. **The middleware order is a literal array.** It is the security boundary, so it is one
   reviewable list rather than `app.use()` calls whose order depends on import order.

Putting Express in front later is an adapter change: only `http/server.ts` knows about
sockets.

### The pipeline

```
transport → authenticate → tenantScope → authorize → rateLimit → idempotency → validate
```

Asserted in `api.test.ts` AND checked inside `buildPipeline`, so a stage added to the
array without being added to `PIPELINE_ORDER` throws at import.

### Five things in Phase 6 that are load-bearing

1. **`declareEvidence` runs inside `withTenant`'s transaction.** `app.transition_evidence`
   is transaction-local, so setting it anywhere else does not work. `store.test.ts` proves
   both directions: the store's writes succeed, and a caller that skips it fails.
2. **Inbound ingestion is service-scoped; the credit is tenant-scoped.** A delivery has no
   merchant until attributed. `provider_webhook_events` and `unattributed_inflows` have
   privileges revoked from `collect_app` so this cannot be done from a tenant connection.
3. **An unauthenticated delivery is not acknowledged.** 401 keeps the provider retrying;
   if the cause is our own misconfigured secret, those retries are what let a real payment
   through once it is fixed.
4. **A `:write` route without an idempotency scope fails a security test.** The most
   likely future mistake in this layer is a new POST route that works in every test and
   charges twice on the first client retry.
5. **Rate limiting is per process.** Across N instances the effective limit is N × max.
   Stated here and in `IMPLEMENTATION-STATUS.md` rather than left for a load test.
   `RateLimiter` is an interface; a shared store is a constructor argument.

---

## 4e. What Phases 7–8 added

Phase 7 built the checkout and session API; Phase 8 built outbound merchant webhooks.

| File | What it is |
|---|---|
| `auth/mfa.ts` | begin / confirm / verify MFA. Two-step enrol; single-use codes |
| `http/cookies.ts` | session cookie construction (HttpOnly, Secure, SameSite) |
| `routes/auth.ts` | login, mfa, mfa/setup, mfa/confirm, logout, /v1/me |
| `routes/checkout.ts` | public `GET /v1/checkout/:paymentId` — the fee-inclusive view |
| `routes/customers.ts`, `routes/paymentLinks.ts` | merchant CRUD + a public link resolve |
| `webhooks/signing.ts` | HMAC signing and the verify recipe merchants use |
| `webhooks/policy.ts` | retry / exhaust / auto-disable rules, pure |
| `webhooks/events.ts` | `emitWebhookEvent` — enqueue in the credit transaction |
| `webhooks/transport.ts` | `WebhookTransport` + SSRF-refusing URL check |
| `webhooks/dispatcher.ts` | the out-of-band delivery sweep |
| `routes/webhookEndpoints.ts` | register / list / rotate / delete endpoints |

### The checkout amount, once more, because it is the thing that costs money

A payment's `amount` is its face value. `nextAction.amountToTransfer` (and the checkout
view's `transfer.amountToTransfer`) is the **fee-inclusive** figure the provider quoted the
payer — ₦5,000 collected as ₦5,102. Checkout displays the latter. Showing the face value
underpays, and the provider auto-reverses an underpayment. `checkout.test.ts` asserts the
two differ.

### Six things in Phases 7–8 that are load-bearing

1. **The session token rotates the moment MFA completes.** A token seen at the
   half-authenticated stage is worthless afterwards.
2. **A half-authenticated session has no permissions.** `/v1/me` returns an empty list, so
   a frontend cannot render a dashboard the session cannot yet use.
3. **Login gives one answer for a wrong password and a locked account**, so it cannot
   enumerate accounts.
4. **A webhook event is enqueued in the SAME transaction as the credit.** No credit without
   an event; no event without a credit.
5. **Delivery never blocks the payment path.** The credit only enqueues; the dispatcher
   sweep sends, retries and exhausts out of band.
6. **A merchant webhook URL is treated as hostile.** `assertSafeWebhookUrl` refuses internal
   and reserved addresses at registration; the residual (DNS rebinding) is
   `WEBHOOK-EGRESS-SSRF`, behind the `WebhookTransport` seam.

---

## 4f. What Phases 9–10 added

Phase 9 built fees and the double-entry ledger; Phase 10 built reconciliation and
settlement recording.

| File | What it is |
|---|---|
| `payments/ledger.ts` | fee computation, `postCollectionCredit`, `postSettlementForTransaction`, `merchantBalance` |
| `routes/balance.ts` | `GET /v1/balance`, derived from the ledger |
| `payments/reconciliation.ts` | the pure classifier — five kinds of disagreement |
| `payments/reconciliationRun.ts` | reads local records, classifies, persists the run + discrepancies |
| `payments/settlement.ts` | stores a settlement and posts the asset movement per disclosed member |

### Five things in Phases 9–10 that are load-bearing

1. **The ledger posting is in the credit transaction.** `postCollectionCredit` runs inside
   `creditCollection`'s `withTenant` tx, so a merchant's balance and the transaction that
   produced it commit or roll back together. The deferred `assert_ledger_balanced` trigger
   refuses an unbalanced group at commit, so a bug here cannot commit a wrong ledger.
2. **The balance is derived, never stored.** `merchantBalance` sums the merchant's payable
   entries. There is no balance column to drift.
3. **The provider fee is never assumed.** Only `verified.providerFee` — the provider's own
   reported figure — is used. If the provider reported none, none is posted and the credit
   is flagged, so settlement reconciles it later. The platform fee comes from a configured
   `fee_rules` row and is **zero** when none applies. Nothing is guessed (`FLW-LIMITS-FEES`).
4. **Accounts are per-merchant.** The ledger tables are tenant-scoped by RLS, so a
   NULL-business platform account is invisible to `collect_app`. Per-merchant accounts keep
   the credit under `collect_app` and make a balance a naturally isolated query.
5. **Settlement never touches the merchant payable, and does not assume structure.** It
   moves our own asset (`provider_clearing` → `settled_cash`) and reveals the provider fee.
   A settlement with no disclosed membership is stored but not posted — attributing a lump
   without the provider telling us how would assume a structure we have not confirmed.

---

## 4g. What Phases 11–12 added

Phase 11 built the merchant dashboard; Phase 12 built the developer surface (API keys,
webhook endpoints, API reference) and folded it into the same app — API keys are
merchant-owned resources, so they belong on the merchant's own authenticated surface, not
in a fourth deployable. The three apps remain **merchant / admin / checkout**.

| File | What it is |
|---|---|
| `collect-api/src/routes/apiKeys.ts` | `POST/GET/DELETE /v1/api_keys` (session-only) + `GET /v1/discrepancies` (`settlements:read`) |
| `collect-api/src/routes/apiKeys.test.ts` | 7 tests: key create (idempotent)/list/revoke, `last4`-only, discrepancy read |
| `collect-merchant/` | new deployable: React 19 + Vite + wouter, plain CSS, node-env pure tests |
| `collect-merchant/src/lib/api.ts` | `CollectClient`; `credentials: "include"`; throws on the error envelope even at `response.ok`; `202` ⇒ `isPending` |
| `collect-merchant/src/lib/money.ts` | integer-safe `formatMinor`; `parseMajorToMinor` rejects excess precision; display has no inverse |
| `collect-merchant/src/lib/session.ts` | `viewFromMe`/`can`/`canUseDeveloperTools`; a half-MFA session gets **no** permissions |
| `collect-merchant/src/lib/apiReference.ts` | the API reference as a data manifest of implemented endpoints |
| `collect-merchant/src/pages/*.tsx` | SignIn, Overview, Payments, Transactions, Customers, PaymentLinks, Discrepancies, Developers, ApiReference |

### Six things in Phases 11–12 that are load-bearing

1. **The dashboard is a separate deployable from admin and checkout.** No shared bundle, no
   shared domain. This is the burned-once rule: an admin surface must never be reachable on
   a customer domain. `collect-merchant` builds independently; `COLLECT_API_BASE_URL` is a
   **required** build-time variable so a bundle can never ship pointed at the wrong API.
2. **Every page reads the real API.** There is no seeded data, no sample statistic. An
   empty state is rendered as empty; a fabricated chart would be a defect.
3. **The API client throws on the error envelope even when `response.ok`.** A `202 Accepted`
   (provider result still indeterminate) maps to an explicit `isPending`, never a success
   payload — so a still-pending payment can never render as complete.
4. **A half-completed MFA session is granted no permissions.** `can(...)` and
   `canUseDeveloperTools(...)` are false until MFA finishes, so the UI never offers a
   control the backend would refuse.
5. **API-key management is session-only.** `api_keys:write` is deliberately not an API-key
   scope; the authorize stage refuses `api_keys:*` for an API-key actor, so a leaked secret
   key cannot mint more keys. The secret is shown exactly once at creation and stored hashed.
6. **Money never round-trips through a float in the browser.** `formatMinor` is integer-safe
   and display-only; amounts sent to the API are composed in minor units directly.

---

## 4h. What Phases 13–14 added

Phase 13 made currency and payment-method availability configuration rather than code;
Phase 14 wired the audit trail into every privileged action and hardened the transport.

| File | What it is |
|---|---|
| `collect-api/src/payments/capability.ts` | `listCurrencyConfig`, `assertCurrencyEnabled`, `resolveCollectionCapability`, `assertCollectionAllowed` |
| `collect-api/src/routes/config.ts` | `GET /v1/currencies` — the availability read the dashboard uses |
| `collect-api/src/audit/context.ts` | `auditFromRequest` — derives the who/where from the request, dispatches `recordAudit` on the background queue |
| `collect-api/src/http/apiLog.ts` | the `api_logs` access-log writer (`recordApiLog` / `writeApiLog`) |
| `collect-merchant/src/lib/currencies.ts` | fetch + select helpers so the dashboard reads availability rather than hard-coding it |

### Seven things in Phases 13–14 that are load-bearing

1. **Two separate questions.** Whether a currency is *enabled* (`currency_config`) and
   whether a (provider, environment, currency, method) collection *may be attempted*
   (`provider_capabilities`) are distinct. Representation is not enablement, and enablement
   is not provider confirmation.
2. **`provider_capabilities` stays empty until a real confirmation exists.** Nothing seeds
   it. An absent row means "unconfirmed", and that is the honest default, not a gap.
3. **Unconfirmed means: refused in production, permitted in sandbox.** Production never
   moves real money on an assumption; sandbox lets a merchant integrate, and the adapter's
   own declared capability still gates the actual provider call. Enabling a currency for
   real is a `provider_capabilities` row, not a code change.
4. **Backend enforces, not just the UI.** `createPayment` calls `assertCollectionAllowed`
   and link creation calls `assertCurrencyEnabled`. A disabled currency is refused server
   side whatever the frontend renders.
5. **The audit trail is finally invoked.** `recordAudit` existed since Phase 3 but was
   never called; every privileged route now records through `auditFromRequest`, and a
   failed login is audited without naming a business (no enumeration in the trail either).
6. **Logging never fails a request.** Audit and access-log writes go on the background
   queue and swallow their own errors — a logging failure is stderr, never a customer
   outage. Under test the occasional "[audit] failed …" at teardown is a background write
   losing the race to a closed test database, not a defect.
7. **Per-IP auth limiting is secondary, account lockout is primary.** The IP limiter caps
   credential-stuffing spread; per-account lockout (Phase 3) is still the main brake on
   guessing one password. Both are per-process (`OPS-RATE-LIMIT-STORE`).

---

## 4i. What Phases 15–16 added

Phase 15 built the end-to-end and failure suites; Phase 16 is the audit
(`REQUIREMENTS-AUDIT.md`). Between them they found **two real defects**.

| File | What it is |
|---|---|
| `src/__tests__/e2e-financial-flow.test.ts` | the whole chain in one run, asserting money + ledger + balance + outbound event + audit together |
| `src/__tests__/e2e-failure-modes.test.ts` | 23 deliberate failures, each ending in "did the money survive?" |
| `src/__tests__/e2e-reconciliation-settlement.test.ts` | reconciliation and settlement on top of a genuinely credited collection, + 3 blocked live paths |
| `docs/payment-collection/REQUIREMENTS-AUDIT.md` | the §-by-§ audit: evidence, blockers, limitations, gaps, defects |

### Five things in Phases 15–16 that are load-bearing

1. **The E2E suites assert money, ledger and the merchant's view TOGETHER.** That is the whole
   point, and it is why both defects surfaced here rather than in production: each layer had been
   correct in isolation for six phases.
2. **`transactions.gross_amount_minor` is the amount ACTUALLY COLLECTED**, not the amount
   requested. A dynamic account is quoted fee-inclusive, so the payer sends more than the face
   amount; the face amount lives on `payments.amount_minor`. Getting this wrong broke reconciliation
   and showed merchants a zero net (defect D1). The transaction row now takes its net and platform
   fee **from the posting result**, so it cannot drift from the ledger.
3. **Every failure path asserts the ledger is untouched.** Held, declined, indeterminate, duplicate
   and unauthenticated must all be indistinguishable from "nothing happened", money-wise.
4. **Five ledger sweeps run after all the provoked failures**: no unbalanced group, no mixed
   currency, no negative payable, no success without a posting, and an unbalanced posting refused
   at COMMIT by the database itself. The sweeps assert they are non-vacuous.
5. **Do not hardcode an instant as an injected clock in a test.** The credit path enqueues on the
   real wall clock, so a fixed dispatch time made `dispatcher.test.ts` fail every day after 12:05
   UTC (defect D2). Derive it from `Date.now()`.

---

## 4j. What the Enterprise UI/UX phase added

A shared design system and all three frontend deployables. Full detail in `DESIGN-SYSTEM.md`; read
that before touching any frontend.

| Package | What it is |
|---|---|
| `artifacts/collect-ui` | The design system: tokens, base layer, primitives, and the tested logic they rest on. **Source-only** — no build step |
| `artifacts/collect-merchant` | The merchant dashboard, rebuilt on the system |
| `artifacts/collect-checkout` | The payer checkout — **new** |
| `artifacts/collect-admin` | The platform console — **new**, design-complete and data-blocked |

### Six things in this phase that are load-bearing

1. **One design language, three bundles.** `collect-ui` is consumed as SOURCE through `exports`, so
   each app compiles its own artifact. The apps never share a bundle or a domain — that constraint is
   why the admin-on-a-customer-domain incident cannot recur — but they cannot drift apart visually
   either.
2. **`resolve.dedupe: ["react", "react-dom"]` in every app.** A linked workspace package with its own
   React resolves twice otherwise: two hook dispatchers and "invalid hook call" from every
   design-system component. Verified by checking both packages resolve to the same pnpm store path.
3. **Tokens are two layers.** Components may only use semantic tokens (`--pp-surface`), never
   primitives (`--pp-blue-600`). Dark mode is therefore a remap of ~40 semantics, not an audit of
   every component.
4. **Accessibility is enforced by types and tests, not by review.** An icon-only `Button` without
   `aria-label` does not compile. `StatusBadge` will not accept a tone. And `contrast.test.ts` parses
   the token file and measures 23 pairings in both themes — it found five real contrast failures on
   its first run, including form borders at 1.47:1.
5. **Checkout is read-only by construction.** Its client exposes exactly one method, `get`, with
   `method: "GET"` hard-coded; a test asserts the prototype has nothing else, so a future page cannot
   casually add a mutation. It shows `transfer.amountToTransfer` and **never** falls back to the order
   total — the fallback is the underpayment bug.
6. **The admin console tells the truth about itself.** All seven surfaces are blocked on a
   platform-admin API that does not exist, and each declares its required endpoint and actor kind as
   tested data. Nothing is simulated: a plausible figure on an admin screen is worse than no figure,
   because that is the screen someone uses to decide whether merchant money is safe.

---

## 5. The platform-admin API — exactly what to do next

**Goal:** the one thing standing between the admin console and real data. `collect-admin` is built,
navigable and accessible; all seven of its surfaces are blocked on backend work that does not exist,
and each declares exactly what it needs in `collect-admin/src/lib/surfaces.ts`.

What is missing, verified against the API rather than assumed:

1. **A platform-staff actor kind.** The pipeline's `Actor` union is `business_user | api_key` only
   (`rbac/permissions.ts`). `platform_staff` exists solely as a value in the audit `actor_type` enum,
   so there is nothing to authenticate a platform operator as. This is the shared root cause of all
   seven blocked surfaces and the first thing to build.
2. **Service-scoped read endpoints.** Every current route is public or scoped to ONE merchant by RLS.
   A platform queue is a different, cross-tenant read: `GET /v1/admin/discrepancies`,
   `/unattributed_inflows`, `/settlements`, `/businesses`, `/audit_logs`, and a ledger position
   aggregate. The tables all exist and are populated; nothing reads them across tenants.
3. **Currency and capability mutation.** `PATCH /v1/admin/currencies/:code` and a
   `provider_capabilities` write. A capability may only be recorded as enabled once Flutterwave has
   actually confirmed it (`FLW-METHODS`) — the table is seeded empty and must stay that way until
   then. Enabling a currency stays a configuration write, never a code change.

**Do not** unblock a surface by pointing it at a merchant-scoped endpoint: that would show one
merchant's data on a platform screen. `surfaces.test.ts` refuses a surface that claims availability
without naming an endpoint, so flipping the flag requires the endpoint to exist.

Also outstanding, and larger: refunds, payouts, disputes, team management and KYB have **no API and
therefore no UI** — seven permissions still have no route (`REQUIREMENTS-AUDIT.md` §5).

**Verify before claiming this complete:** a platform operator authenticates as a platform actor and
not as a merchant user; every admin read is service-scoped and cannot be satisfied by a tenant
client; no `provider_capabilities` row is enabled without a recorded confirmation; and every surface
flipped to `available` names the endpoint it reads.

## 5-0000. Phase 15–16's own instructions, for reference

**Goal:** prove the complete financial flow end to end, test failure deliberately, then audit every
requirement.

Steps taken: three E2E suites over the real HTTP pipeline and real Postgres, covering the happy
path (payment → account → webhook → verify → credit → ledger → balance → outbound event → audit),
23 deliberate failures (duplicate events, declines, indeterminate verification, under/overpayment,
currency mismatch, unauthenticated and malformed deliveries, idempotency replay/conflict/held,
authorization boundaries), and reconciliation/settlement on a genuinely credited collection — each
asserting the balance and ledger were untouched by anything that did not complete. Five
ledger-consistency sweeps close every suite. Two defects were found and fixed (D1: the transaction
recorded the requested rather than the collected amount; D2: a hardcoded test clock). The blocked
Flutterwave dependencies stayed blocked — 17 tests, 8 blockers, all reported by name — and Phase 16
recorded the full audit in `REQUIREMENTS-AUDIT.md`.

## 5-000. Phase 13–14's own instructions, for reference

**Goal:** currency/capability configuration (13) and security hardening + audit logging (14).

Steps taken: `payments/capability.ts` resolves currency enablement (`currency_config`) and
provider capability (`provider_capabilities`, seeded empty) — sandbox permits an unconfirmed
capability for integration, production refuses it, and a confirmed row enables it with no
engine change; `assertCollectionAllowed` gates `createPayment` and `assertCurrencyEnabled`
gates link creation; `GET /v1/currencies` and `collect-merchant/lib/currencies.ts` make the
dashboard read availability instead of hard-coding it. Then `auditFromRequest` wired
`recordAudit` into login/MFA/logout, API-key create/revoke, webhook endpoint changes and
payment creation; a per-IP limiter guards the auth endpoints; HSTS is sent where HTTPS is
required; and `api_logs` records one masked access row per request. `provider_capabilities`
stayed empty, no provider fee or capability was assumed, and every existing ledger,
reconciliation, authorization and idempotency invariant was preserved.

## 5-0. Phase 11–12's own instructions, for reference

**Goal:** the merchant dashboard (Phase 11) and the developer dashboard + documentation
(Phase 12), on the real Collection API, with merchant/admin/checkout kept as separate
deployables.

Steps taken: a standalone `collect-merchant` app (React 19 + Vite + wouter, plain CSS) that
reads only the tenant-scoped API over HttpOnly session cookies; balance/payments/
transactions/customers/links/discrepancies pages, each a real read with an honest empty
state; the developer surface folded in (API-key CRUD with the secret shown once, webhook
endpoint management, an API reference generated from the implemented endpoints); backend
`routes/apiKeys.ts` for key CRUD (session-only) and `GET /v1/discrepancies`
(`settlements:read`). Provider fees stayed provider-reported, reconciliation stayed a
detector, and the blocked Flutterwave dependencies stayed blocked — no provider data was
faked to build a screen.

## 5a. Phase 9's own instructions, for reference

**Goal:** fees and the internal double-entry ledger.

Steps taken: fee computation from `fee_rules` (default zero, never guessed); provider fee
used only as provider-reported; `postCollectionCredit` posts Dr `provider_clearing` /
Cr `platform_fee_revenue` / Cr `merchant_payable` inside the credit transaction; balance
derived via `merchantBalance` and exposed at `GET /v1/balance`; the deferred
`assert_ledger_balanced` trigger is the enforcement, not an application check.

## 5b. Phase 10's own instructions, for reference

**Goal:** reconciliation and settlement.

Steps taken: a pure `reconcile()` classifier (missing_locally, missing_at_provider,
amount_mismatch, reversed, duplicate); `recordReconciliationRun` persists a run and queues
attributable findings (unattributable money stays in the run record); `recordSettlement`
stores a settlement and posts `provider_clearing` → `settled_cash` per disclosed member,
storing-but-not-posting when membership is absent. Live provider/settlement reads are
`[BLOCKED:FLW-CRED]` / `[BLOCKED:FLW-SETTLEMENT-APPROVAL]`.

## 5c. Phase 7–8's own instructions, for reference

**Goal:** the checkout experience, the merchant session surface, and outbound webhooks.

Steps taken:

1. Session routes over `auth/` (login, mfa, mfa/setup, mfa/confirm, logout, /me), all
   `permission: null` reading the cookie directly. CSRF applies via the transport stage.
2. Public `GET /v1/checkout/:paymentId` displaying `amountToTransfer`, never `amount`, and
   never changing state.
3. Payment link CRUD + a public `GET /v1/links/:linkId` resolve (create-from-link deferred:
   a public mutation needs a non-tenant idempotency design).
4. Customers CRUD, idempotent on email.
5. Outbound webhooks: register endpoints (secret shown once), enqueue an event in the credit
   transaction, sign with HMAC over `timestamp.body`, dispatch out of band with capped
   backoff, auto-disable a dead endpoint, refuse SSRF URLs at registration.

## 5d. Phase 6's own instructions, for reference

**Goal:** the HTTP surface. API keys already work; this is the layer that carries them,
plus the repository behind the engine's `PaymentStore` port.

Steps:

1. **`PaymentStore` repository.** Implement the port in `payments/engine.ts` over
   `withTenant` / `withService`. Inbound webhook ingestion is **service-scoped** — a
   delivery has no merchant until it has been attributed. The credit itself is
   tenant-scoped once attribution has resolved the business.
   Every status update must `SET LOCAL app.transition_evidence` (and
   `app.actor_type` / `app.actor_id` where an actor exists) inside the same transaction,
   or migration 0005's trigger refuses the write. `app.transition_reason` is optional and
   ends up in the audit row.
2. **Express app + middleware**, wiring Phase 3's decisions: API key verification,
   session cookies, CSRF on the cookie surface, per-route permission declarations,
   `errors.ts` → response mapping. Nothing checked inside a handler where it can be
   forgotten.
3. **Idempotency middleware** using `payments/idempotency.ts`. Scope per route.
   `fingerprintRequest(method, path, body)` for the fingerprint. On an unrecognised
   failure after an outbound call, record `indeterminate` — never release.
4. **Webhook endpoint.** Call `processInboundCollection` and answer
   `provider.acknowledgeWebhook()` when `result.acknowledge` is true, and a 4xx when it
   is false. Do **not** acknowledge an unauthenticated delivery: if the cause is our own
   misconfigured secret, the provider's retries are what let a real payment through once
   it is fixed.
5. **Merchant API**: payments, virtual accounts, customers, payment links, transactions.
   Every route tenant-scoped, every write permission-gated.
6. **Expiry sweep worker** using the `expiry_sweep` evidence kind and
   `payments_nonterminal_idx`. It may only write `expired` — migration 0005 refuses
   anything else from that evidence.

**Verify before claiming Phase 6 complete:** an unauthenticated webhook must not be
acknowledged and must persist nothing; a replayed request with a different body must be
409; an interrupted money-moving request must leave an `indeterminate` record that a
retry cannot execute; and a `viewer` must be unable to reach any write route.

## 5e. Phase 4's own instructions, for reference

**Goal:** PulsePay's own provider interface, and a Flutterwave adapter behind it, with
every capability declared rather than assumed.

Steps:

1. **`providers/CollectionProvider.ts`** — PulsePay's interface, in PulsePay's language.
   No Flutterwave type, field name, status string or endpoint may appear in it.
   Include `capabilities(): ReadonlySet<Capability>`; a capability that has not been
   confirmed for our account is **absent**, and calling it yields
   `errors.notImplemented(...)` naming the requirement.
2. **`providers/flutterwave/v3/client.ts`** — the HTTP client. Credentials from
   `COLLECT_FLW_*` only; never the consumer app's `FLW_*`. Assert the key prefix matches
   `COLLECT_APP_ENV` at construction and refuse to build on mismatch, since v3 has no
   separate sandbox host.
3. **`providers/flutterwave/strategies/`** — one `MerchantStructureStrategy` per
   candidate in `provider_accounts.structure`, selected by
   `COLLECT_FLW_MERCHANT_STRUCTURE`. Implement only the model Flutterwave confirms;
   leave the others as declared-unsupported. See `FLW-MERCHANT-STRUCTURE`.
4. **`providers/flutterwave/egress/`** — the payout transport boundary, so a fixed-IP
   proxy can be added later as configuration. See `FLW-EGRESS-IP`.
5. **Normalisation at the boundary.** `payment_type: "bank_transfer"` becomes PulsePay's
   own method enum; provider statuses map to `transaction_status` × `settlement_status`.
   Amount comparison uses the money module in exact minor units.
6. **Capability seeding stays empty.** Do **not** add `provider_capabilities` rows for
   methods Flutterwave has not confirmed for this account. This is an explicit standing
   instruction, and `schema-invariants.test.ts` asserts the table is empty.
7. **Tests.** Adapter behaviour against a boundary double in test scope only; the double
   must not be reachable from a deployed process. Live round-trips stay
   `blockedTest("FLW-CRED", …)`.

**Verify before claiming Phase 4 complete:** a capability absent from `capabilities()`
must yield `501` and not a silent failure; the adapter must refuse to construct with a
key whose prefix contradicts `COLLECT_APP_ENV`; and no Flutterwave-specific string may
appear outside `providers/flutterwave/`.

## 5f. Phase 3's own instructions, for reference

**Goal:** merchant authentication, the permission matrix, and the tenant-scoped data-access layer that
every later phase builds on.

Steps:

1. **Tenant-scoped database client.** A `withTenant(businessId, fn)` helper that opens a transaction,
   issues `SET LOCAL ROLE collect_app` and `SET LOCAL app.business_id`, and runs the callback. And a
   `withService(fn)` counterpart. Every repository takes `businessId` as a **required** argument —
   there must be no method that can query a business-owned table without one.
   *Test:* the same cross-tenant assertions as `tenant-isolation.test.ts`, but through the client
   rather than raw SQL.
2. **Password authentication** for `business_users`: bcrypt cost 12, email verification, brute-force
   lockout using `failed_login_count` / `locked_until`. Session cookie separate from every consumer
   cookie name.
3. **TOTP MFA**, mandatory for `owner` and `finance`. Secret encrypted with `COLLECT_ENCRYPTION_KEY`
   into `business_users.mfa_secret_enc`.
4. **Permission middleware** reading `role_permissions`. Declared per route, never checked inside a
   handler where it can be forgotten. Read via the **service role** — the tenant role has no
   privilege on that table by design.
5. **API key verification**, following `ARCHITECTURE.md` §6.2 exactly: cheap malformed rejection
   before any database hit, `SHA-256(pepper ‖ secret)` lookup, timing-safe comparison, expiry check,
   **environment gate**, then bind `business_id` + `scopes` + `environment` to the request.
   Use `newApiKeySecret()` and `last4()` from `db/ids.ts`.
6. **`can_request_live(businessId)`** — one server-side function returning the list of unmet
   requirements, reading `kyb_requirements`. Both the merchant checklist and the admin review screen
   must call it, so they cannot disagree.
7. **Audit rows** for login, MFA enrolment, key creation and key revocation.

**Verify before claiming Phase 3 complete:** a revoked key must stop authenticating; a sandbox key
must be refused on a production deployment and vice versa; a `viewer` must be unable to reach any
write route; and a cross-tenant read must return 404 rather than 403.

---

## 6. Blocked areas and the exact unblock step

Full detail in `EXTERNAL-DEPENDENCIES.md`. Summary:

| Blocker | Blocks | Unblock |
|---|---|---|
| `FLW-CRED` | any live provider call | dashboard → Settings → API Keys; set `COLLECT_FLW_*` per environment |
| `FLW-MERCHANT-STRUCTURE` | provider-side merchant provisioning | written answer from Flutterwave; set `COLLECT_FLW_MERCHANT_STRUCTURE` |
| `FLW-EGRESS-IP` | outbound payouts | provision static egress; whitelist; set `COLLECT_FLW_EGRESS_MODE` |
| `FLW-SETTLEMENT-APPROVAL` | real settlement data | confirm approval + destination |
| `FLW-METHODS` | offering a payment method | written enabled-methods list → `provider_capabilities` |
| `FLW-WEBHOOK-SIG` | verification against real deliveries | written confirmation + empirical sandbox check |
| `FLW-ACCOUNT-SEPARATION` | clean reconciliation | decide separate vs shared account |
| `FLW-LIMITS-FEES` | payout limits/fees | commercial terms in writing |
| `DNS-DOMAINS` | deployment | confirm hostnames |
| `SECRETS-KMS` | encryption at rest | generate `COLLECT_ENCRYPTION_KEY`, `COLLECT_API_KEY_PEPPER` |
| `LEGAL-CBN` | production launch only | legal/compliance sign-off |

**None of these stop the build.** Each is wrapped in an interface, driven by configuration with no
default, and fails closed with a named error.

---

## 7. Open questions the owner must answer

Settled since Phase 1:
- **"Customer" means the merchant** in the virtual-account flow. Dynamic VAs are the default; static
  VAs are supported by the schema and gated behind `FLW-VA-STATIC-IDENTITY`.
- **The settlement destination is configurable** per provider account, so an alternative can be
  introduced without a migration.

Still open:

1. **`FLW-MERCHANT-STRUCTURE`** — which v3 subaccount product is the platform model? Prompt §7 says
   "a supported subaccount structure … on v3"; prompt §19 says funds settle into "Flutterwave MFB
   wallets" and *not* to each merchant's own bank account. Those point at two different documented
   products with different money flows. `provider_accounts.structure` represents all three, so this
   does not block Phase 3 — but it must be answered before provider provisioning is built.
2. **`FLW-ACCOUNT-SEPARATION`** — separate Flutterwave account for Collect, or shared with the
   consumer app? Recommendation: separate. Sharing risks webhook cross-delivery, a shared secret hash,
   and commingled settlement reporting.
3. **Frontend packaging** — confirm that `collect-web` with `APP_TARGET ∈ {merchant, admin}` (two
   domains, two bundles, zero shared code path, bundle-separation test) satisfies the "standalone
   admin application" requirement, or whether the admin panel should be a wholly separate package.
   Needed before Phase 11.
4. **`DB-ROLES`** — who provisions the `collect_app` login and confirms it is not a superuser? This is
   the single most important operational requirement: getting it wrong leaves every isolation policy in
   place and silently inert.

---

## 8. How to verify the current state yourself

```bash
export PATH="/root/.nvm/versions/node/v22.23.2/bin:$PATH"
cd /path/to/PulsePay

# Consumer and mobile code must be untouched — expect NO output
git status --short -- artifacts/api-server artifacts/pulsepay-web \
                      artifacts/pulsepay-mobile lib/ pnpm-workspace.yaml

# The suite, and the blocked-dependency report it prints
pnpm --filter @workspace/collect-api run test
pnpm --filter @workspace/collect-api run typecheck
pnpm run typecheck:libs

# Re-derive the audit figures in ARCHITECTURE.md §2
find artifacts/api-server/src -name '*.ts' -not -path '*__tests__*' | wc -l   # 165
grep -rE 'app\.(get|post|put|patch|delete)\("/' artifacts/api-server/src | wc -l   # 366
grep -rE 'app\.(get|post|put|patch|delete)\("/v1' artifacts/api-server/src | wc -l # 0
```

To confirm the payment lifecycle rules the same way, read `src/payments/dbRules.test.ts`. It
asserts, against a real Postgres, that the SQL and TypeScript rule tables agree edge for
edge, that a status change with no declared evidence is refused, that an admin cannot mark
a payment succeeded while it can cancel one, that a `successful` transaction without a
provider transaction id is refused, and that an `indeterminate` idempotency record survives
a `DELETE ... WHERE expires_at < now()`.

To confirm tenant isolation yourself rather than trusting this document, read
`src/__tests__/tenant-isolation.test.ts`. It asserts, through the application's own database role,
that an unfiltered `SELECT` returns only one merchant's rows, that another merchant's row addressed by
primary key returns nothing, that scope left unset returns nothing, and that cross-tenant update,
delete, insert and reassignment are all refused.

---

## 9. Conventions to follow

- **TypeScript**, ESM, Node ≥20.19, pnpm only (a `preinstall` hook rejects npm/yarn).
- **Express 5** and **Drizzle**, matching the existing backend.
- **zod** for validation at the edge; parameterised queries only.
- **Vitest**, `*.test.ts` under `src/__tests__/`.
- Comments explain **why**, not what — the existing codebase documents the incident behind each
  defensive measure, and that convention is worth continuing. It is why the invariants in §2 survived.
- Money in application code is always integer minor units plus an explicit currency.
- Every new environment variable is documented in `EXTERNAL-DEPENDENCIES.md` on the same commit.

---

## 10. Definition of done for any phase

A requirement is complete only when it is **implemented + connected + functional + tested**.

Not complete because a file exists. Not complete because a screen renders. Not complete because a
route responds. At the end of every phase: re-read the relevant prompt sections, fill in the phase
checklist in `IMPLEMENTATION-STATUS.md`, fix what is missing, re-run tests, then update all four
documents in this directory.

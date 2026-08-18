# PulsePay Payment Collection — Handoff

**Written for a coding agent or engineer taking over with no prior context.** Read this file first,
then `ARCHITECTURE.md`, then `EXTERNAL-DEPENDENCIES.md`, then `IMPLEMENTATION-STATUS.md`.

**Position at handoff:** Phase 1 complete. Architecture agreed in documentation form.
**No implementation code exists yet.** Phase 2 has not started.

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

### 1.2 This product is not the consumer banking app

`artifacts/api-server` + `artifacts/pulsepay-web` are the **consumer neobank**. Collect is a separate
product. It must not read or write consumer tables. The consumer Flutterwave integration
(`api-server/src/flutterwave.ts`, v3, wallet funding + bills) stays exactly as it is.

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

## 4. Phase 2 — exactly what to do next

**Goal:** the `collect` Postgres schema, migrations, and the money module, with tests.

**Do not start until the two questions in §6 are answered**, or until the owner explicitly says to
proceed with the fork-tolerant design as specified.

Steps:

1. Create `artifacts/collect-api` with `package.json`, `tsconfig.json`, vitest config. Register in
   `pnpm-workspace.yaml`. One commit.
2. Implement `src/money/` first — multi-currency integer minor units with a per-currency exponent.
   Carry over the consumer module's proven properties: digit-by-digit string parsing (never
   `parseFloat`), an explicit safe-range assertion, half-up rounding in exactly one place, comparison
   helpers. **Unit-test this before anything depends on it.**
3. Write migration `0001_collect_schema.sql`: the `collect` schema, enums, and the entity list in
   `ARCHITECTURE.md` §4.2. Every money column paired with an explicit currency. Every business-owned
   table with `business_id NOT NULL` and composite unique constraints. `environment` on every table
   holding money, credentials or events.
4. Write migration `0002_collect_rls.sql`: enable and **force** RLS on every `collect` table, with
   policies keyed to `app.business_id`.
5. Build the migration runner: records applied versions, refuses out-of-order application, runs inside
   a transaction.
6. Add Drizzle table definitions mirroring the SQL, and `lib/db/drizzle.collect.config.ts`.
7. Tests: migrations apply cleanly to an empty database and are idempotent; every table has RLS
   enabled **and forced**; money module unit tests; a constraint test proving two businesses can hold
   the same `reference` and that a duplicate within one business is rejected.
8. Update all four documents in `docs/payment-collection/`. Then, and only then, Phase 2 is complete.

**Verify before claiming completion:** a table without `business_id`, without `environment`, without
RLS forced, or with a money column lacking a currency column is a Phase 2 defect.

---

## 5. Blocked areas and the exact unblock step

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

## 6. Open questions the owner must answer

1. **`FLW-MERCHANT-STRUCTURE`** — which v3 subaccount product is the platform model? Prompt §7 says
   "a supported subaccount structure … on v3"; prompt §19 says funds settle into "Flutterwave MFB
   wallets" and *not* to each merchant's own bank account. Those point at two different documented
   products with different money flows. The schema tolerates all three candidates without change, but
   the answer determines which strategy is implemented first. See `EXTERNAL-DEPENDENCIES.md`.
2. **`FLW-ACCOUNT-SEPARATION`** — separate Flutterwave account for Collect, or shared with the
   consumer app? Recommendation: separate. Sharing risks webhook cross-delivery, a shared secret hash,
   and commingled settlement reporting.
3. **Frontend packaging** — confirm that `collect-web` with `APP_TARGET ∈ {merchant, admin}` (two
   domains, two bundles, zero shared code path, bundle-separation test) satisfies the "standalone
   admin application" requirement, or whether the admin panel should be a wholly separate package.

---

## 7. How to verify the current state yourself

```bash
cd /path/to/PulsePay

# Confirm no Collect implementation code exists yet
ls artifacts/                       # expect: api-server, mockup-sandbox, pulsepay-mobile, pulsepay-web
ls docs/payment-collection/         # expect: the four markdown documents

# Confirm the consumer app is untouched
git diff --stat main -- artifacts/ lib/    # expect: no output

# Re-derive the audit figures in ARCHITECTURE.md §2
find artifacts/api-server/src -name '*.ts' -not -path '*__tests__*' | wc -l   # 165
grep -cE 'app\.(get|post|put|patch|delete)\("/' -r artifacts/api-server/src   # 366 total
grep -rcE 'app\.(get|post|put|patch|delete)\("/v1' artifacts/api-server/src   # 0 versioned
```

---

## 8. Conventions to follow

- **TypeScript**, ESM, Node ≥20.19, pnpm only (a `preinstall` hook rejects npm/yarn).
- **Express 5** and **Drizzle**, matching the existing backend.
- **zod** for validation at the edge; parameterised queries only.
- **Vitest**, `*.test.ts` under `src/__tests__/`.
- Comments explain **why**, not what — the existing codebase documents the incident behind each
  defensive measure, and that convention is worth continuing. It is why the invariants in §2 survived.
- Money in application code is always integer minor units plus an explicit currency.
- Every new environment variable is documented in `EXTERNAL-DEPENDENCIES.md` on the same commit.

---

## 9. Definition of done for any phase

A requirement is complete only when it is **implemented + connected + functional + tested**.

Not complete because a file exists. Not complete because a screen renders. Not complete because a
route responds. At the end of every phase: re-read the relevant prompt sections, fill in the phase
checklist in `IMPLEMENTATION-STATUS.md`, fix what is missing, re-run tests, then update all four
documents in this directory.

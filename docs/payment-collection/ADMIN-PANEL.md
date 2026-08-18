# Payment Collection — Admin Panel architecture

The internal operations console for PulsePay staff. A **fourth deployable**, alongside
`collect-merchant`, `collect-checkout` and `collect-api`. It is not the merchant dashboard, not the
developer surface, and not the consumer PulsePay application.

---

## 1. Phase 1 — what the audit of the existing system found

I inspected the backend before designing anything. The findings below are what the design is built
on, and several of them contradict what a normal admin panel would assume.

### 1.1 There was no platform-staff actor at all

`src/rbac/permissions.ts` defines exactly two actors, and **both carry a required, non-nullable
`businessId`**:

```ts
export type Actor = BusinessUserActor | ApiKeyActor;
```

Every consumer dereferences it unconditionally — `tenantScope`, `requireActor`, the rate-limit key.
So "add an admin flag to the existing session" is not a shortcut that was available: there is no
actor that can represent a person who belongs to no merchant. The only pre-existing trace of the idea
is an unused `platform_staff` member of the `actor_type` audit enum.

That is fortunate, because it means the panel could not have been built on merchant authentication
even carelessly.

### 1.2 Merchant authorization is a database-backed matrix that refuses unknown roles

`collect.role_permissions` is seeded per `business_role`, and `loadRoleMatrix` **throws** on any row
whose role is not a known `BusinessRole`. So staff roles must **not** be added to `business_role` or
to that table — doing so would break every merchant request. Staff need a parallel vocabulary.

### 1.3 Tenant isolation is row-level security bound to a session variable

`withTenant` sets `SET LOCAL ROLE collect_app` plus `set_config('app.business_id', …, true)`, and
every policy is `business_id = collect.current_business_id()`. `withService` sets
`SET LOCAL ROLE collect_service` and deliberately sets **no** scope — its policy is
`USING (true) WITH CHECK (true)`.

An admin panel is inherently cross-tenant, so it cannot use `withTenant`. But `withService` is
**full read *and write* across every merchant**, with RLS providing no backstop whatsoever. Handing
that to a read-only investigation screen is more authority than the screen needs. §2.3 addresses this.

### 1.4 The state machine already forbids the dangerous admin action

`admin_action` appears on **no edge into `succeeded` / `successful`**, in the TypeScript
(`src/payments/stateMachine.ts`) *and* independently in the database (`status_transition_rules` +
`enforce_status_transition` trigger, migration 0005). Support can cancel and annotate; **nobody can
manufacture a payment success from the admin panel.** The panel inherits that and must not try to
work around it.

### 1.5 Every admin queue already exists in the schema, with no writer

`payment_discrepancies`, `unattributed_inflows`, `compliance_events` and `reconciliation_runs` all
carry `state`/`resolved_by`/`resolved_at`/`resolution_note` columns and share the
`unattributed_state` vocabulary (`open | resolved | returned | written_off`). **Nothing writes them.**
Those resolution endpoints are precisely the admin panel's work — the schema was built expecting it.

Similarly, `businesses.onboarding_state`, `suspended_reason`, `live_enabled` and `risk_tier` exist,
and the audit action names `business.suspended` / `business.live_enabled` are already reserved — but
**no code writes any of them.**

### 1.6 The audit log was mutable

`collect.audit_logs` is **not** in the append-only trigger list, has no `updated_at`, and the blanket
grant at migration 0002 gives `collect_app` and `collect_service` `UPDATE` and `DELETE` on it. So
before this work, application code could rewrite its own audit trail. Migration 0006 closes that —
see §3.3.

### 1.7 What is genuinely blocked, and stays blocked

Twelve provider blockers are registered in `src/__tests__/support/blocked.ts`. The panel **displays**
these as named blocked states; it does not paper over them. In particular `FLW-CRED` means no live
provider round-trip, so "provider connection status" is a real configuration/diagnostic reading, not
a fabricated green tick.

---

## 2. Phase 2 — the admin architecture

```
collect-admin (SPA, its own Railway service, its own domain)
        │  HTTPS + HttpOnly staff session cookie + Origin check
        ▼
collect-api  /v1/admin/**        ← same backend, separate route namespace
        │
        ├── authenticate      → PlatformStaffActor (third Actor arm)
        ├── authorize         → staffPermission, checked server-side, always
        ├── withPlatformRead  → collect_platform DB role: SELECT only, secrets revoked
        └── withService       → only for the few audited write actions
                │
                ▼
        one PostgreSQL, one payment engine, one ledger, one provider integration
```

No second payment engine, no second database, no duplicated Flutterwave client, no copy of merchant
financial records. The panel is an interface over the existing infrastructure.

### 2.1 A third actor, with no tenant

```ts
export interface PlatformStaffActor {
  readonly kind: "platform_staff";
  readonly staffId: number;
  readonly staffPublicId: string;
  readonly role: StaffRole;
  readonly permissions: ReadonlySet<StaffPermission>;
  readonly mfaSatisfied: boolean;
}
```

Deliberately **no `businessId` and no `environment`**. A staff member belongs to no merchant, and
pretending otherwise — by giving the actor an "impersonated" business id — would have made every
existing tenant-scoped code path silently accept staff, which is the opposite of what is wanted.
Because the field is absent, `context.tenant` stays `null` for staff and any handler that calls
`requireActor` **fails closed** rather than operating on an accidental tenant.

### 2.2 A separate permission vocabulary, and a boundary enforced both ways

`StaffPermission` is a distinct union, namespaced `admin:*`, held in
`collect.platform_staff_role_permissions` — a separate table from `role_permissions`, so
`loadRoleMatrix` is untouched.

Routes declare `staffPermission` instead of `permission`. The router refuses at import time to
register a route that declares neither and gives no `publicReason`, so an unguarded admin endpoint
cannot exist by omission.

The boundary is enforced in **both** directions, which matters more than it sounds:

- A staff actor presented at a merchant endpoint is denied — `authorize()` returns
  `insufficient_role` for `kind === "platform_staff"`. Staff must not be able to act *as* a merchant.
- A merchant actor (session or API key) presented at an admin endpoint is denied. A merchant API key
  is a bearer token held by a third party; it must never reach platform tooling.

### 2.3 Reads go through a read-only database role

Migration 0006 adds a third role, **`collect_platform`**:

- `SELECT` only. No `INSERT`, `UPDATE` or `DELETE` on anything. A bug in an admin read handler
  cannot write, and a compromised admin session cannot mutate through a read path.
- A `platform_read` RLS policy `FOR SELECT TO collect_platform USING (true)` on every table, so it is
  intentionally cross-tenant — that is the panel's job — but the authority is visible in the
  catalogue rather than implied.
- **Secret columns are revoked at the column level.** `business_users.password_hash`,
  `api_keys.secret_hash`, `webhook_endpoints.signing_secret_enc`, `business_directors.bvn_enc` /
  `nin_enc`, `platform_staff.password_hash` / `mfa_secret_enc` and the staff session token hashes are
  all unreadable by this role. §11, §20 and §21 of the requirement say never display secrets; this
  makes the strongest available version of that promise — the admin read path *cannot* select them,
  so no future handler can leak one by accident.

Writes use `withService`, deliberately, in a small number of named service functions that each audit
what they did. The asymmetry is the point: reading is broad and safe, writing is narrow and recorded.

### 2.4 Roles

Six, seeded in the database (§3.2 lists the exact matrix):

| Role | Purpose |
|---|---|
| `super_admin` | Everything, including staff management |
| `operations` | Merchants, transactions, payments, settlements, reconciliation, webhook retry |
| `support` | Look-up and investigation only. **No financial configuration, no writes** |
| `finance` | Fees, settlements, reconciliation, financial reporting |
| `technical` | Webhooks, provider integration, API monitoring, technical logs |
| `compliance` | Merchant verification, risk, audit, suspicious activity |

Support deliberately holds **no** write permission at all, and no fee, currency or capability
permission — the requirement says support must not get unrestricted financial privileges, and the
cleanest reading of that is that an investigation role investigates.

---

## 3. Phase 2 — migration 0006

### 3.1 Tables

- `platform_staff` — staff identity. `password_hash` (same bcrypt(sha256(pw)) scheme as merchants, so
  the existing `src/auth/password.ts` is reused, including its lockout policy), `mfa_secret_enc`,
  `mfa_enrolled_at`, `mfa_last_step`, `status`, `failed_login_count`, `locked_until`.
- `platform_staff_sessions` — mirrors `business_sessions`: SHA-256 token hash only, dual idle +
  absolute expiry clocks, `mfa_satisfied`, revocation. A **different cookie name** from both the
  merchant dashboard and the consumer app.
- `platform_staff_role_permissions` — the matrix, as data.

All three are platform tables: no `business_id`, RLS enabled and forced, a `service_access` policy,
and `REVOKE ALL … FROM collect_app` so a merchant request cannot read staff rows even by accident.

### 3.2 MFA is mandatory for every staff role

Not configurable. A staff member with `mfa_enrolled_at IS NULL` authenticates to a session whose
`mfaSatisfied` is false, and such a session can do exactly three things: enrol, confirm, or log out.
It holds **no** admin permission — `authorize` denies before consulting the matrix. Merchant auth
makes MFA mandatory only for `owner` and `finance`; for a console that can suspend a merchant, that
threshold is too low.

### 3.3 The audit log becomes immutable to the application — by REVOKE, not by trigger

`REVOKE UPDATE, DELETE ON collect.audit_logs FROM collect_app, collect_service, collect_platform`.

I used privileges rather than the existing `collect.forbid_mutation()` trigger, and the reason is a
real interaction worth recording. `audit_logs.business_id` is
`REFERENCES collect.businesses(id) ON DELETE SET NULL`. A `forbid_mutation` trigger fires on **any**
`UPDATE`, including the one Postgres performs itself to satisfy that referential action — so the
trigger would have made deleting a business impossible, with an error blaming the audit table.
Referential actions run with the privileges of the referencing table's owner, so `REVOKE` blocks
application tampering while leaving the `SET NULL` working.

`api_logs` gets the same treatment. `compliance_events` deliberately does **not** — it has a
resolution workflow that must be able to write `resolved_at`.

---

## 4. What the panel may and may not do

Every button performs a real backend operation, or it is not there.

**Implemented write actions**, each permission-gated, validated server-side, confirmed in the UI and
audited:

| Action | Permission | Backend truth |
|---|---|---|
| Suspend / restore / activate merchant | `admin:merchants:write` | writes `onboarding_state`, `suspended_reason`; a suspended merchant's sessions are revoked and its production keys stop authenticating |
| Change risk tier | `admin:merchants:write` | writes `risk_tier` |
| Enable live mode | `admin:merchants:write` | refused unless `onboarding_state = 'approved'` — the database CHECK `live_requires_approval` enforces it independently |
| Resolve discrepancy / unattributed inflow | `admin:reconciliation:write` | writes `state`, `resolution_note`, `resolved_by/at`. **Never edits a financial figure** |
| Retry webhook delivery | `admin:webhooks:retry` | enqueues the next attempt for the existing event; the event payload is untouched, so a retry cannot change what is delivered |
| Enable currency | `admin:config:write` | refused unless a confirmed `provider_capabilities` row exists |
| Enable provider capability | `admin:config:write` | refused unless the provider adapter declares the technical capability |

**Deliberately absent**, because the backend cannot honestly support them yet:

- Forcing a payment to succeed — structurally impossible, see §1.4. The panel has no such control.
- Triggering a live reconciliation pull or settlement sync — blocked on `FLW-CRED` /
  `FLW-SETTLEMENT-APPROVAL`. The panel displays recorded runs and returns a **named 501** if asked to
  start one.
- Payouts, refunds and disputes — tables and enums exist, no service code does. Shown as blocked,
  not as empty tables that imply they work.
- Editing any amount, fee figure or ledger entry. The ledger is append-only by trigger; corrections
  are compensating entries, which is a finance workflow and not a text box.

---

## 5. Deployment

`collect-admin` keeps its own Railway service, its own domain, its own `railway.json`, its own
Dockerfile and Caddyfile, and its own build-time `COLLECT_API_BASE_URL`. It shares the backend and
the database, and duplicates neither: no second payment engine, no second database, no copy of the
Flutterwave client, no copy of any merchant financial record.

The service holds **no runtime environment variable and no secret of any kind** — it is static
files behind Caddy, and the session cookie is set by the API's origin rather than this one.

Two operational requirements that are easy to miss:

- The admin origin must appear in `COLLECT_CORS_ALLOWED_ORIGINS`. The console sends its session
  cookie on every request, and that list fails closed — an omission presents as a console where
  sign-in appears to work and every subsequent request fails.
- The first `super_admin` must be created with `pnpm --filter @workspace/collect-api run
  staff:create`, because the console cannot create it: doing so needs `admin:staff:write`, and
  holding that needs being signed in as staff.

It is a **staff** surface, so it stays network-restricted in addition to being authenticated — see
`RAILWAY-SETUP.md` §6. Authentication makes the console safe to expose; it does not make exposing it
wise, and a login form on a public domain is a standing invitation to credential stuffing against
accounts that can suspend a merchant.

---

## 6. What is built, and what is honestly still missing

### 6.1 Built and tested

| Area | Backing endpoint(s) | Tested |
|---|---|---|
| Staff auth: password → MFA → session | `/v1/admin/auth/*`, `/v1/admin/me` | 14 tests |
| RBAC across six roles | `platform_staff_role_permissions` | 22 tests |
| Dashboard, merchants, transactions, trace | 19 read endpoints | 57 tests |
| Privileged actions | 10 write endpoints | 34 tests |
| Security posture | — | 36 tests |
| Console (client logic) | — | 35 tests |

### 6.2 Limitations, stated rather than hidden

None of these is a defect in the panel; each is an external dependency the panel reports by name.

- **Reconciliation has never run.** Pulling the provider's transaction listing needs confirmed
  credentials (`FLW-CRED`), so the dashboard reports `lastRun: null` with that blocker instead of
  zeroed counters — which would read as "reconciliation ran and found nothing wrong".
- **`provider_transactions` is empty.** It is the reconciliation spine and nothing writes it yet, so
  the trace's independent provider records are empty even for a healthy credited payment. The trace
  says so, because an empty provider-records section on a successful payment would otherwise imply
  the provider had no record of it.
- **Settlement membership is often undisclosed** (`FLW-SETTLEMENT-APPROVAL`), so those settlements
  post no ledger movement and the list marks them `not disclosed` rather than showing zero
  transactions.
- **Net amounts are incomplete where the provider reported no fee** (`FLW-LIMITS-FEES`). Provider
  fees are never estimated, so the trace attaches a limitation rather than showing a net that looks
  complete.
- **`provider_capabilities` is empty** (`FLW-METHODS`), so no currency can be enabled today and the
  console's enable buttons are disabled with that reason printed beside them.
- **Payouts, refunds and disputes have no service code.** Tables and status enums exist; nothing
  writes them. The panel therefore has no screen for them — an empty table implying they work would
  be worse than their absence.
- **No staff-management writes.** `admin:staff:write` exists and the staff list is read-only in the
  console; accounts are created by CLI. Adding a create/disable screen is a small, separate piece of
  work, and inventing it here would have meant shipping a screen with no tests for the
  privilege-escalation cases it opens.
- **Nothing has been observed against a live provider.** No container was run in this environment and
  no real Flutterwave call has ever succeeded, so every provider-facing figure is derived from what
  the adapter reports rather than from a live round trip.

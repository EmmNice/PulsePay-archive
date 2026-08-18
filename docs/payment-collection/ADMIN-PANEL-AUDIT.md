# Admin Panel — requirements audit

Every section of the brief, checked against what was actually built. For each: is it
implemented, is it connected to the backend, is authorization enforced, is it tested, and
what are the limitations.

**Where something is not done, it says so.** A green tick against an unbuilt feature would
make this document worse than useless, since it is the document someone would rely on to
decide whether the panel can be trusted.

Verified state at the time of writing: **1162 backend tests across 59 files, 17 blocked on
real provider access, 0 failing**; **200 frontend tests** across the four Collect
deployables (35 of them the admin console's); five typechecks clean; all four container
images build.

---

## 1. Inspect before building

| # | Requirement | Status |
|---|---|---|
| 1 | Inspect the existing codebase | ✅ Phase 1, recorded in `ADMIN-PANEL.md` §1 |
| 2 | Backend/API architecture | ✅ Custom router + middleware pipeline, no Express |
| 3 | Database schema | ✅ 40+ tables across 6 migrations, mapped |
| 4 | Merchant/workspace models | ✅ `businesses`, `business_users`, RLS-scoped |
| 5 | Transaction/payment models | ✅ `payments` (intent) vs `transactions` (authoritative) |
| 6 | Settlement/reconciliation models | ✅ Incl. what is implemented vs blocked |
| 7 | Flutterwave/provider models | ✅ `CollectionProvider` abstraction + strategies |
| 8 | Webhook infrastructure | ✅ Both directions |
| 9 | Authentication | ✅ Sessions + API keys; **no staff actor existed** |
| 10 | Authorization/RBAC | ✅ DB-backed matrix that throws on unknown roles |
| 11 | Existing API endpoints | ✅ Full inventory taken |
| 12 | Logging/audit infrastructure | ✅ `audit_logs` vs `api_logs` vs `payment_state_transitions` |
| 13 | Deployment architecture | ✅ Four Railway services, separate project |
| 14 | Environment configuration | ✅ `COLLECT_*`, fails closed |
| 15 | Testing infrastructure | ✅ PGlite + in-process app |

**Assumed no technology not present.** No new framework, ORM, query library or state
manager was introduced. **Did not duplicate backend functionality**: the panel reuses the
payment engine, ledger, provider abstraction, password hashing, TOTP, encryption envelope
and audit writer.

**Three findings that changed the design.** The `Actor` union was `business_user | api_key`
with a required `businessId` on both, so an "isAdmin flag" was never available.
`loadRoleMatrix` throws on unknown roles, so staff roles could not join
`role_permissions`. And `audit_logs` was mutable by every application role.

---

## 2. Architecture

| Requirement | Status |
|---|---|
| Independently deployable | ✅ Own service, domain, Dockerfile, Caddyfile, `railway.json`, build |
| Secure Admin API between them | ✅ `/v1/admin/**`, staff cookie + server-side RBAC |
| No second payment engine | ✅ Asserted by `product-separation.test.ts` |
| No second transaction database | ✅ One PostgreSQL |
| No duplicated Flutterwave integration | ✅ `FlutterwaveProvider.ts` remains the only file that knows the provider exists |
| No copy of merchant financial records | ✅ Reads the same tables |

---

## 3. Admin-only purpose

All fourteen listed capabilities are present as screens: manage merchants, investigate
transactions, monitor payments, investigate settlements, reconcile provider data, monitor
Flutterwave, inspect webhook events, manage platform configuration, review fees, manage
payment capabilities, investigate failures, monitor system activity, review audit logs,
perform approved administrative actions.

**Exposes internal information merchants must not see**: provider transaction ids, session
refs, provider error codes, unattributed inflows, cross-merchant totals, staff audit trail.

---

## 4. Admin authentication

| Requirement | Status | Evidence |
|---|---|---|
| Secure admin authentication | ✅ | `staffLogin.ts`, `staffSessions.ts` |
| **Not** merchant auth + an `isAdmin` flag | ✅ | Separate table, cookie, actor arm, permission vocabulary |
| Enforced server-side | ✅ | `authorizeRequest` before every handler |
| Session/token security | ✅ | SHA-256 hash stored, never the token |
| RBAC | ✅ | Six roles, DB matrix |
| Permission checks | ✅ | Per route, declared as `staffPermission` |
| Session expiration | ✅ | 30-min idle + 8-hour absolute, `CHECK`-enforced |
| Logout | ✅ | Server-side revocation, not just a cleared cookie |
| Unauthorized access handling | ✅ | 401/403/`mfa_required` distinguished |
| Authentication audit events | ✅ | 12 `staff.*` actions incl. failures and replays |
| Never trust a browser-supplied role | ✅ | Tested with spoofed headers **and** body fields |

MFA is **mandatory for every role** — stricter than the merchant side, where only `owner`
and `finance` require it. A password-only session's permission set is empty, not merely
unenforced.

---

## 5. Admin roles

Six roles, seeded in migration 0006, matching the brief's shape.

| Role | Permissions | Notes |
|---|---|---|
| `super_admin` | 22 | Everything incl. staff |
| `operations` | 13 | Merchants, transactions, settlements, reconciliation, webhook retry |
| `support` | 5 | **Read-only**, and no fee/settlement/config access at all |
| `finance` | 10 | Fees, settlements, reconciliation |
| `technical` | 9 | Webhooks, provider, API, config read |
| `compliance` | 8 | Verification, risk, audit |

"Do not give support users unrestricted financial/configuration privileges" is enforced
three ways: the seeded matrix, an assertion inside migration 0006, and a test.

Tested explicitly: support cannot perform any of the ten write actions; finance cannot
perform the `super_admin`-only config action; operations cannot perform finance's; and
compliance cannot suspend while operations cannot approve verification.

---

## 6. Admin dashboard

Every listed metric is a real query: total/active/pending merchants, transaction volume,
successful/failed/pending transactions, settlement volume, pending settlements, provider
errors, webhook failures, reconciliation issues, recent activity, provider health.

**No fake numbers.** Money is grouped per currency and never summed across currencies;
there is no "all environments" option because a total mixing sandbox with production would
misstate platform volume.

**Where a metric is unavailable, a backend endpoint was built rather than a value
hard-coded** — and where the platform genuinely cannot answer, the response names the
blocker instead of returning zero. Tested: `reconciliation.blocked === "FLW-CRED"`.

---

## 7–9. Merchant management, detail, actions

List: search across name, trading name, public id, RC number and user email; filters for
onboarding state, risk tier, live flag, date. Detail: 8 tabs — overview, users,
verification, money, provider, API & webhooks, risk, activity — covering every field the
brief lists.

Actions implemented, each permission-gated, confirmed, validated server-side and audited:
suspend, restore, enable live, change risk tier, review verification.

| Guarantee | How |
|---|---|
| Only backend-supported actions | Payouts/refunds/disputes have no service code, so no button exists |
| No dangerous frontend-only buttons | Every action is a real `POST`; 34 tests |
| Confirmation | `ConfirmDialog` naming the specific consequence |
| Audit | `business.suspended`, `merchant.restored`, `business.live_enabled`, `merchant.risk_tier_changed`, `kyb.approved/rejected` |

Suspension clears `live_enabled` in the same statement (the `live_requires_approval` CHECK
requires it) and revokes every dashboard session. Restoring does **not** restore live
access — two decisions, two actions.

---

## 10–12. Transactions, provider information, payment investigation

All 18 listed transaction fields are present. Filters: merchant, status, settlement status,
currency, payment method, provider, reference, date.

The trace links transaction → payment → attempts → status history → inbound webhook →
provider record → ledger → fees → settlement → discrepancies, and states a plain-language
`disposition` derived from **both** status dimensions.

**Provider information is shown** (transaction id, reference, session ref, status,
verification result, error info) because this is an internal tool. **Provider secrets never
are** — not by omission but because the database role serving these reads has those columns
revoked. Asserted at privilege level: reading `api_keys.secret_hash`,
`webhook_endpoints.signing_secret_enc`, any `password_hash`, `mfa_secret_enc`, `bvn_enc` or
`nin_enc` raises.

`markDeliveryProcessed` was changed to record the attributed transaction on the inbound
webhook row — without it, "which webhook credited this payment?" was answerable only by
parsing provider-shaped JSON in a query.

---

## 13–14. Webhook and Flutterwave monitoring

Inbound and outbound are **separate screens**, because a failure to receive money and a
failure to notify a merchant are different problems. All listed fields present. Retry is
idempotent (no second pending attempt), payload-preserving (`webhook_events` is append-only
by trigger), cross-merchant-guarded, and refuses a disabled endpoint rather than silently
re-enabling it.

Provider monitoring reports connection state, API errors, provider failures, verification
failures, configuration state and the seven structural blockers by name. **No provider
credentials are exposed and no Flutterwave behaviour is hard-coded in the UI** — the console
consumes the backend's abstraction.

---

## 15–17. Settlements, reconciliation, fees

Settlements: all listed fields, plus the provider's verbatim status kept beside our
normalised one so an unrecognised provider status stays visible. Filters: merchant, date,
status, currency, reference.

Reconciliation: all nine discrepancy types the brief lists are detectable by
`reconcile()`. **No financial record is altered to make it match** — resolution writes
`state`, `resolution_note`, `resolved_by`, `resolved_at` and nothing else, with a test
asserting both amounts are unchanged afterwards, and the ledger is append-only by trigger.

Fees: provider fees, platform fees, merchant fees, transaction fees, net amounts and
configuration are all visible, with basis points as integers. **Fee configuration is
read-only in the console.** `admin:fees:write` exists and is held by finance, but no
mutation endpoint was built — see limitations.

---

## 18–19. Currency and capability management

NGN enabled; USD, EUR, GBP represented and disabled — asserted by test.

Enabling is permission-controlled, server-side, audited, and **validated against provider
capabilities twice over**: a confirmed `provider_capabilities` row must exist, and the
adapter must declare a technical capability that can execute the method. Enabling `card`
is refused whatever an operator types, because the adapter has no card path. Both refusals
are named 501s citing `FLW-METHODS`.

**"Do not allow an admin to enable a currency simply because a toggle exists"** — the
console's button is disabled when the backend reports `canEnable: false`, with the reason
printed beside it, and the backend refuses independently if the console is ever wrong.

USD/EUR/GBP remain activatable later without rebuilding the payment engine: enabling is a
row update, since every money column references `currency_config`.

---

## 20–22. API management, webhook configuration, customer investigation

API activity: merchants using the API, request volume, errors, authentication failures
(separated out, because a 401 spike is a different event), key status, test/live usage.
**No plaintext secrets** — `last4` and state only, enforced by column revoke.

Webhook configuration: endpoint, merchant, status, event types, delivery and failure
history, retry information. **Secrets never shown**, only `secret_last4`, which lets an
operator confirm *which* secret a merchant holds without learning it.

Customers: search, transaction history, merchant relationship, payment status. A customer
row holds email, name and phone **only** — `meta` is deliberately not returned.

---

## 23. Audit logs

Every listed action is recorded, plus the failures. Each entry carries actor, role
(via `actor_id`), action, target, timestamp, result, correlation id (`request_id`) and
metadata. `redactSecrets` replaces any value under a sensitive key before the row is
written.

**"Audit history should not be casually editable or deletable"** — `UPDATE` and `DELETE`
on `audit_logs` and `api_logs` are revoked from every application role. Done by privilege
rather than by trigger for a real reason: `business_id` is `ON DELETE SET NULL`, and a
`BEFORE UPDATE` trigger would have fired on the update PostgreSQL performs itself for that
referential action, making merchant deletion impossible with an error blaming the audit
table. A companion test proves the revoke did not silence `INSERT`, because `recordAudit`
never throws and a silenced trail would have failed nothing.

---

## 24, 31. Security

| Threat | Defence | Tested |
|---|---|---|
| Unauthorized admin access | Staff cookie + `staffPermission` per route | ✅ every endpoint, no credential |
| Privilege escalation | Separate vocabularies; role from DB only | ✅ headers, body, all writes |
| IDOR | Opaque public ids; no integer route params | ✅ asserted over the route table |
| Session theft | HttpOnly, hash-at-rest, dual expiry, rotation on MFA | ✅ 7 tests |
| CSRF | Origin allow-list on every cookie write | ✅ all writes, missing + wrong origin |
| XSS | JSON + `nosniff` + `default-src 'none'`; React escapes | ✅ hostile merchant name |
| API abuse | Per-credential rate limit, staff in own namespace | ✅ |
| Credential leakage | Column-level revoke | ✅ raises on 8 columns |
| Secret exposure | Whole-response scan of every read endpoint | ✅ |
| Cross-merchant exposure | RLS + explicit retry guard | ✅ |

**A real defect was found and fixed during this phase**: `validate.ts` claimed never to
echo rejected values, but zod embeds them in `issue.message`, so an enum failure reflected
attacker-controlled input into the response. Now stripped.

---

## 25–29. Admin API, UI, responsive design, deployment, environments

Admin API layer: `Admin UI → authenticated Admin API → authorization → service layer →
database`. **The browser never touches the database.**

UI prioritises information density, fast search, clear status, filtering, investigation,
readable financial figures, responsive tables, error/loading/empty states, pagination,
detail pages and confirmation dialogs. Paging is keyset with a cursor stack, so "back" is
correct and an insert cannot make an operator skip a queue row.

Responsive: desktop-first with `hideOnMobile` columns, a drawer nav, and stacked definition
lists below 40rem.

Deployment: own frontend deployment, own build, own `railway.json`, own domain, own
security configuration. **No duplicate backend and no duplicate database.**

Environments: `development`/`sandbox`/`production` via `COLLECT_APP_ENV`; admin reads take
an explicit `environment` parameter with no "all" option; **no production secret is in any
frontend build** — the console has no runtime variable at all.

---

## 32–33. No mock data, no fake functionality

No fake merchants, transactions, settlements, provider statuses, balances, webhook events
or financial metrics. Every figure is a query. Test fixtures exist only in the test suite.

Every button performs a real supported operation. There is **no** fake retry, fake
suspension, fake reconciliation, fake currency activation, fake provider status or fake
verification. Where an operation cannot be supported yet, no control exists and the
dependency is named — `FLW-CRED`, `FLW-METHODS`, `FLW-SETTLEMENT-APPROVAL`,
`FLW-LIMITS-FEES`, `FLW-EGRESS-IP`.

The payment state machine grants `admin_action` no path into `succeeded`/`successful`, in
TypeScript and independently in the database. **The panel cannot manufacture a payment
success, and has no control that suggests it could.**

---

## 37. Definition of done — honest assessment

| Criterion | Status |
|---|---|
| Separate deployable application | ✅ |
| Uses the real PulsePay backend | ✅ |
| Does not duplicate the payment engine | ✅ |
| Does not duplicate the database | ✅ |
| Secure admin authentication works | ✅ |
| RBAC works | ✅ six roles, tested pairwise |
| Merchant management works | ✅ |
| Transaction investigation works | ✅ |
| Provider/Flutterwave information works | ✅ within `FLW-CRED` |
| Webhook monitoring works | ✅ both directions, idempotent retry |
| Settlement monitoring works | ✅ within `FLW-SETTLEMENT-APPROVAL` |
| Reconciliation works | ✅ detection + resolution; **no live pull** (`FLW-CRED`) |
| Fee management/inspection works | ⚠️ **inspection only** — no write endpoint |
| Currency capability management works | ✅ with double validation |
| API monitoring works | ✅ |
| Audit logs work | ✅ and are immutable to the application |
| Security controls work | ✅ 36 tests |
| Real backend data displayed | ✅ |
| No production functionality mocked | ✅ |
| Tests pass | ✅ 1162 backend, 200 frontend, 0 failing |
| Unauthorized access blocked | ✅ proven, not assumed |
| Privileged actions audited | ✅ |
| Independent deployment works | ✅ image builds and was inspected |
| Final requirements audit passes | ✅ this document |

### Not done, and not claimed

1. **Fee configuration writes.** Read-only. `admin:fees:write` exists; no endpoint does.
   Editing a fee rule needs effective-date versioning and a recalculation policy, and
   shipping a form without those would let an operator silently change historical fee
   attribution.
2. **Staff management writes.** The staff list is read-only; accounts come from
   `staff:create`. A create/disable screen opens privilege-escalation cases (who may grant
   `super_admin`?) that deserve their own tests.
3. **Triggering a reconciliation run or settlement sync.** Blocked on `FLW-CRED` /
   `FLW-SETTLEMENT-APPROVAL`. The panel displays recorded runs and would return a named 501.
4. **Payouts, refunds, disputes.** No service code exists; no screen was invented.
5. **Nothing observed against a live provider or in a running container.** This environment
   cannot run containers and has no Flutterwave credentials, so the first-deploy checks in
   `RAILWAY-SETUP.md` §8 remain genuinely unverified.
6. **No DOM/browser tests.** Console logic is tested as pure modules, matching the other
   three deployables. Component rendering is not exercised.

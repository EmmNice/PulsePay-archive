# PulsePay Payment Collection — Implementation Status

**Living document.** Updated at the end of every phase, per prompt §35.
**Current position:** Phase 1 complete (audit + architecture plan). **Awaiting approval to begin Phase 2.**
**No implementation code has been written.**

Companion documents: `ARCHITECTURE.md` (design), `EXTERNAL-DEPENDENCIES.md` (blockers),
`HANDOFF.md` (how to continue).

---

## Phase ledger

| # | Phase | Status | Notes |
|---|---|---|---|
| 1 | Repository audit + architecture plan | ✅ **Complete** | This document set. Superseded `docs/discovery/` (PR #26) |
| 2 | Database / domain model + migrations | ⬜ Not started | Fork-tolerant per `FLW-MERCHANT-STRUCTURE` |
| 3 | Auth, authorization, merchant isolation, RBAC | ⬜ Not started | RLS proven by tests before anything relies on it |
| 4 | Provider abstraction + Flutterwave adapter | ⬜ Not started | Partly blocked: `FLW-CRED`, `FLW-MERCHANT-STRUCTURE` |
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

| | Count |
|---|---|
| Passing | 0 |
| Blocked (external dependency) | 0 |
| Failing | 0 |

No tests yet — Phase 1 produced documentation only.

**Anticipated blocked tests** (tagged, reported, never faked):

| Test | Blocker |
|---|---|
| live charge create/verify round-trip | `FLW-CRED` |
| provider merchant provisioning | `FLW-MERCHANT-STRUCTURE`, `FLW-CRED` |
| payout leaves our network to a real bank | `FLW-EGRESS-IP`, `FLW-CRED` |
| real settlement read | `FLW-SETTLEMENT-APPROVAL` |
| signature verification against a real delivery | `FLW-WEBHOOK-SIG`, `FLW-CRED` |

---

## Tracked future refactors

| Item | Why deferred | Trigger to revisit |
|---|---|---|
| Converge `collect-api/src/money` with `api-server/src/money.ts` into a shared package | Extraction from `api-server` is deferred while mobile PR #191 is active; Collect additionally needs multi-currency minor units | after PR #191 merges |
| Share the inbound webhook pipeline as a package | same conflict constraint | after PR #191 merges |

---

## Deviations from the prompt, and why

| Prompt text | Deviation | Reason |
|---|---|---|
| §2 "do not create duplicate systems" | A Collect-local money module parallels `api-server/src/money.ts` | Multi-currency requirement (§16) + owner instruction not to extract while PR #191 is active. Convergence tracked above. |
| §34 phase order | Security (§25) and testing (§29) are applied continuously, not only in Phases 14–15 | Prompt §23/§25 require security "built per-feature, not bolted on". Phases 14–15 remain as consolidated audit gates. |

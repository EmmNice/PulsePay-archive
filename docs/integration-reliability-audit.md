# Integration reliability audit — PulsePay external providers

**Date:** 9 September 2026
**Basis:** production database (read-only), production Railway variables, live provider API probes, and the code at `a5a447fe`.
**Status of each claim below is labelled** `CODE VERIFIED`, `SANDBOX VERIFIED`, `PRODUCTION VERIFIED`, or `NOT VERIFIED`.

---

## 0. The finding that dominates everything else

**All three money providers are pointed at sandbox environments in production.** `PRODUCTION VERIFIED`

| Provider | Role | Effective base URL in production | How |
|---|---|---|---|
| Swerv | card issuing | `https://sandbox.swervpay.co/api/v1` | `SWERV_BASE_URL` **unset** → bare `??` default in `PaymentConfig.ts:186` |
| 9PSB | wallet / WAaS / bills | `http://102.216.128.75:9090` | `PSB_BASE_URL` set to a host that is a hardcoded `SANDBOX_HOST_MARKER`, over **plaintext HTTP** |
| VTPass | airtime, data, cable, electricity | `https://sandbox.vtpass.com` | `VTPASS_BASE_URL` **unset** → bare `??` default in `PaymentConfig.ts:104` |

Proof for Swerv, by probing the live API with the production credentials:

- `sandbox.swervpay.co` → `/auth` HTTP 200; `GET /cards/card_19Lrk…` returns the customer's card with `balance=2.11 USD`, which **matches the `virtual_cards` row exactly**.
- `api.swervpay.co` → `/auth` HTTP 500 `{"message":"failed to authenticate"}`.

So the production Swerv credentials are **sandbox-only credentials**. There is no live Swerv account configured.

### What this has cost, in production data

- **37 `bill_refund` rows totalling ₦65,431.** Refunded vends: airtime 14, cable 11, data 9, electricity 2, subscription 1. Against 21 completed. Nearly every bill purchase fails and refunds — the sandbox cannot vend.
- **₦4,679 of real naira credited as `card_withdrawal`** against sandbox card movements.
- **₦15,000 `card_funding` + ₦14,450 `card_issuance_fee`** charged for sandbox cards.
- Scale: 16 users, 6 wallets holding ₦62,425.30, 6 cards, 134 transactions.

### Why nobody was told

`providerUrlWarnings` in `env.ts` opened with:

```js
const v = (env[name] ?? "").trim();
if (!v) return;      // unset → no warning
```

That is only sound if unset means unused. For `PSB_BASE_URL` it is: it resolves through
`resolveProviderBaseUrl`, which **throws in production** when unset. For Swerv and VTPass it is not —
their `PaymentConfig` getters are bare `process.env.X ?? "https://sandbox…"` expressions that never
reach that guard, so unset silently *selects* a sandbox.

`VTPASS_BASE_URL` was additionally absent from the checked list altogether.

Net effect: `/api/diag/readiness` reported `swerv: configured true`, `cardIssuing: configured true`,
`blockingCount: 1`, and one warning naming only `PSB_BASE_URL`. **A deployment issuing cards and
selling airtime against sandboxes looked correctly configured** — and that report was used to
conclude the card path was healthy.

A test in `go-live.test.ts` named *"does not warn about a variable that is simply unset"* asserted
this blind spot as correct behaviour.

**Fixed in this change** (detection only — see §7 for what was deliberately not changed).

---

## 1. Architecture map

### Inbound webhook routes `CODE VERIFIED`

| Route | Auth | Handler |
|---|---|---|
| `POST /api/webhooks/swerv` | `webhookIpAllowlist` + constant-time `X-SWERV-SECRET` shared secret, **fails closed** | `webhooks/swervWebhook.ts:118` |
| `POST /api/webhooks/vtpass` | `webhookIpAllowlist` | `webhooks/vtpassCallback.ts` |
| `POST /api/webhooks/:provider` | `webhookIpAllowlist` | generic dispatch (`psb`, `flutterwave`) |

### Reliability infrastructure that ALREADY EXISTS `PRODUCTION VERIFIED`

This is the most important section for anyone planning work here. **Much of what a reliability brief
would ask you to build is already present and working.** Do not rebuild it.

| Concern | Existing mechanism | State |
|---|---|---|
| Durable webhook inbox | `card_webhook_events` — `event_key` UNIQUE, `raw_payload jsonb`, `signature_verified`, `process_status`, `process_error`, `processed_at`; indexes on `(received_at, provider)` and `card_id` | **Working**, 31 rows, with meaningful notes e.g. `"withdrawal 9 confirmed, ₦1379 credited"` |
| Event dedupe, provider-scoped | `event_key` = `swerv:card.transaction:<sha1>` | Working |
| Inbound idempotency | `idempotency_keys` — UNIQUE `(user_id, scope, request_key)`, with `fingerprint`, `state`, stored `response_status`/`response_body` for replay | **Working**, 42 rows, scope `card.withdraw` |
| Signature rejection audit | `webhook_logs` — UNIQUE `(provider, event_ref)` | Working; contains `rejected_bad_auth` rows for forged PSB and Flutterwave receipts |
| Provider-scoped transaction uniqueness | `card_withdrawals_provider_txn_idx` UNIQUE `(provider, provider_transaction_id) WHERE NOT NULL`; `card_withdrawals_provider_ref_idx` UNIQUE `(provider, provider_ref) WHERE NOT NULL` | Correct — already provider-scoped, as §5 of the brief requires |
| One-at-a-time withdrawal | `card_withdrawals_one_pending_per_card_idx` UNIQUE `(card_id) WHERE status='PENDING'` | Working |
| Card withdrawal reconciliation | `cards/withdrawalReconciler.ts`, boot + `setInterval` 15 min at `routes.ts:16121`, plus `POST /api/admin/card-withdrawals/reconcile` | Working |
| Transaction investigation | `admin/transactionTrace.ts` joins `webhook_logs`, `webhook_queue`, `idempotency_keys` | Present |
| Audit logging | `admin_audit_logs`, `admin_audit_trails`, `compliance_audit_logs`, `security_events` | Present |
| Async delivery | `email_outbox`, `push_outbox` | Present |

### Genuine gaps `PRODUCTION VERIFIED`

1. **`webhook_queue` is unused — 0 rows.** The table exists with `attempts` / `last_error`, and
   `routes.ts:23423` marks entries stuck over 10 minutes as failed, but nothing enqueues. There is
   **no operating retry or dead-letter path** for webhooks. Failed events rely on the provider
   redelivering.
2. **`transactions.reconciliation_status`, `last_requery_at`, `requery_attempts`, `provider_status`,
   `reconciliation_note` are NULL / 0 across all 134 rows.** The columns exist; nothing populates
   them. So reconciliation covers **card withdrawals only** — wallet funding, transfers, bills and
   subscriptions have no safety net. This is the same "built but never wired" pattern as
   `getCardTransactions`, which had zero non-test callers until recently.
3. **The durable inbox is card-only.** `card_webhook_events` is rich; other providers get the much
   thinner `webhook_logs` (no payload, no attempt count, no retry state). There is no
   provider-agnostic inbox.
4. **No unified state machine.** Statuses are strings validated per call site. `card_withdrawals` has
   a genuine claim-based transition guard (`inArray(status, SETTLEABLE_STATUSES)`), which is the right
   pattern; `transactions` does not have an equivalent.
5. **`bill_purchases` does not exist** — the table the reconciliation queue reads is named
   differently; bills live on `transactions` with `bill_provider` / `provider_status`.
6. **No metrics or alerting.** Failure signalling is `console.error` plus `recordProviderFailure`.
   No paging on stuck money.

---

## 2. Answers to the brief's final-audit questions

Scoped honestly to **card withdrawals**, the one flow with end-to-end reconciliation.

| # | Question | Answer |
|---|---|---|
| 1 | Webhook processed twice → double financial effect? | **No.** `event_key` UNIQUE dedupes; `confirmWithdrawal` claims via conditional `UPDATE … WHERE status IN (settleable)`. `CODE VERIFIED` + covered by tests |
| 2 | Lost webhook recoverable? | **Yes**, for card withdrawals — reconciler polls the issuer ledger every 15 min. **No** for every other flow |
| 3 | Can an API timeout create duplicates? | **No** for withdrawals — indeterminate failures go to `NEEDS_REVIEW` keeping the hold, never retried blindly. Outbound idempotency keys to providers are **NOT VERIFIED** elsewhere |
| 4 | Can an event modify the wrong customer's transaction? | Guarded for withdrawals: `providerTransactionId` match, amount corroboration, exactly-one-candidate rule, category check |
| 5 | Can an invalid webhook affect money? | **No** — Swerv webhook fails closed on a missing secret; forged receipts are recorded as `rejected_bad_auth` |
| 6 | Failed ledger → falsely successful transaction? | **No** for withdrawals — the claim and the credit are in one transaction; a throw rolls both back |
| 7 | Can an admin investigate a stuck transaction? | **Yes** — `needs-review`, `reconcile`, and the new per-withdrawal `issuer-view` |
| 8 | Can failed events be replayed safely? | **Partially.** Replay is idempotent where `event_key` exists, but there is no replay UI and no dead-letter queue in operation |
| 9 | Recovery after restart? | **Yes** for withdrawals — the sweeper runs on boot. But scheduling is an in-process `setInterval`, so it depends on the process staying up and would run per-instance if scaled horizontally |
| 10 | Can we determine what happened? | For cards, yes. For bills/transfers, only partially |
| 11 | All critical flows idempotent? | **No.** Cards yes; others unverified |
| 12 | All critical flows reconciled? | **No.** Cards only |
| 13 | Secrets protected? | Mostly — no secret logging found; but 9PSB traffic is over **plaintext HTTP** |
| 14 | Alerts for serious failures? | **No** |

---

## 3. Recommended sequence

Ordered by ratio of risk removed to risk introduced.

1. **Decide the provider go-live question (§0).** Everything else is secondary; hardening the
   plumbing while the water is a sandbox is polishing the wrong thing. Needs live 9PSB, Swerv and
   VTPass credentials, which do not currently exist.
2. **Make Swerv and VTPass fail closed in production** by routing their base URLs through
   `resolveProviderBaseUrl`, exactly as PSB already does. *Deliberately not done in this change* —
   it would immediately stop all card and bill features, because no live credentials exist. It is
   the correct end state and must be sequenced with step 1.
3. **Move 9PSB off plaintext HTTP.**
4. **Wire the reconciliation columns** that already exist on `transactions`, reusing the
   `withdrawalReconciler` shape (claim-based, provider-authoritative, audited).
5. **Put `webhook_queue` into service** as the retry + dead-letter path, with an admin replay screen.
6. **Generalise `card_webhook_events`** into a provider-agnostic inbox, keeping its `event_key`
   dedupe design.
7. **Metrics and alerting** on stuck money, mismatch rate and webhook failure rate.

---

## 4. What this change actually did

Scope was kept deliberately narrow: **the detection defect only.**

- `providerUrlWarnings` now judges the **effective** URL, warning when an unset variable falls back
  to a sandbox host, and naming the consequence.
- `PROVIDER_URL_FALLBACKS` records each variable's real fallback, with a test that reads
  `PaymentConfig.ts` and fails if the table drifts — or if a **new** provider is added with a bare
  sandbox default. That test is what found VTPass.
- `VTPASS_BASE_URL` added to the checked set; `providerHostsLive.envVars` is now derived from the
  table rather than hand-listed.
- Corrected the test that asserted the blind spot, preserving the real distinction it was reaching
  for (unset-and-refuses-to-boot vs unset-and-silently-sandboxes).

No runtime provider behaviour was changed. `blockingCount` should rise from 1 to 2 once deployed,
naming `SWERV_BASE_URL` and `VTPASS_BASE_URL`.

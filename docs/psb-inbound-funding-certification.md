# 9PSB inbound funding — sandbox certification, phase 1

**Date:** 9 September 2026 · **Base commit:** `7606debe`
**Environment:** `PROVIDER_ENV` unset ⇒ **sandbox**. Nothing was switched to live. `PSB_BASE_URL` = the 9PSB sandbox host.
**Classification at the end of this phase:** **NOT READY** — see §8. Not yet *Sandbox Verified*, and the reason is a sandbox limitation, not a code defect.

---

## 1. What was already implemented — and is correct

The existing implementation is considerably stronger than the brief assumed. None of this was rebuilt.

| Property | How it is achieved | File |
|---|---|---|
| **The webhook's amount is never trusted** | Every credit is re-confirmed server-to-server via `POST /api/v1/notification_requery`. `authoritativeAmount = confirmation.amount` with **no `?? evt.amount` fallback** — a holder of the Basic credential cannot name their own amount | `handleInboundWebhook.ts:476-508` |
| Confirmation is fail-closed on four counts | echoed session id must match; echoed account must match; a success envelope with no amount is refused ("cannot price this inflow"); success requires `responseCode 00`/`SUCCESS` | `PsbInboundWebhook.ts:437-469` |
| **Idempotency, database-enforced ×2** | (a) `webhook_logs` UNIQUE `(provider, event_ref)` claimed *before* processing; (b) partial UNIQUE index `uniq_transactions_credit_marker` on `transactions(note) WHERE note LIKE '%\_ref:%'`, marker built by `creditNoteTag()` ⇒ `psb_ref:<ref>` | `schema.ts:1586`, `migrate_wallet_integrity.ts:98` |
| Atomic credit | `creditWallet` = `SELECT … FOR UPDATE` + conditional `UPDATE wallets` (KYC cap enforced *in the WHERE*, so no TOCTOU) + `INSERT transactions`, all in **one** `db.transaction` | `storage.ts:431-485` |
| Unattributable money is never guessed | `describeAccountOwner` uses `.limit(2)` and **refuses on two matches**; unmatched money goes to `inbound_credit_quarantine` with a `critical` alert, not to a wallet | `storage.ts:896-933`, `handleInboundWebhook.ts:536-614` |
| Auth is constant-time and fails closed | `timingSafeStringEqual` with a same-length dummy compare on mismatch; returns false when either secret is unset | `security.ts:641-684` |
| Receipt written **before** auth | so a rejected delivery still leaves a trace | `handleInboundWebhook.ts:92-112` |
| PND holds, KYC balance cap, integer-kobo fee netting | present and tested | `handleInboundWebhook.ts:643-755` |

**Existing test coverage** (all passing): `webhook-amount-trust.test.ts`, `webhook-unrecognised-money.test.ts`, `inbound-credit-quarantine.test.ts` (590 lines, DB-backed), `psb-documented-payloads.test.ts`, `shared-virtual-account.test.ts`, `psb-webhook-simulator.test.ts`, `webhook-and-ledger-hardening.test.ts`.

## 2. Sandbox capability probe — evidence

Run against the sandbox with the deployment's own credentials. Read-only; nothing was created or moved.

| Call | Result | Verdict |
|---|---|---|
| `POST /waas/api/v1/authenticate` | **HTTP 200**, token received | `SANDBOX VERIFIED` |
| `POST /waas/api/v1/wallet_enquiry` `{accountNo}` | **HTTP 200** `{"responseCode":"00","data":{"availableBalance":0.0,…}}` | `SANDBOX VERIFIED` |
| `POST /waas/api/v1/wallet_transactions` | **HTTP 200** `{"status":"SUCCESS","message":"Transaction history","data":{"responseCode":"00","successful":true,"message":[]}}` | `SANDBOX VERIFIED` — endpoint works; **list is empty on every account** |

Correction recorded for honesty: an earlier probe reported `wallet_enquiry` as broken (HTTP 400 `accountNo is required`). That was **my probe script** sending `accountNumber`; the production client correctly sends `accountNo`. No defect.

## 3. Issues discovered

### 3.1 The receipt log missed 9PSB's second payload shape — **FIXED**

`earlyRef` read `nipsessionid ?? data.tx_ref ?? orderref` only. 9PSB documents **two** transfer shapes and `parse()` handles both; the LONG shape's reference is `transaction.externalreference` and it has no `nipsessionid`. So `earlyRef` resolved to `"none"`, the guard skipped the insert, and **no receipt row was written at all** for LONG-format credits.

That defeats the only purpose of the step: the receipt exists so a delivery rejected at the door leaves a durable trace. For LONG-format inflows, a forged or misconfigured delivery was invisible — exactly the case an operator would be investigating.

Fixed at `handleInboundWebhook.ts`, accepting both `externalreference` and `externalReference` (both spellings appear in 9PSB's docs and `parse()` accepts both), plus `data.reference` for the Flutterwave shape the same handler serves.

### 3.2 Inbound funding had **no reconciliation of any kind** — **PARTIALLY FIXED**

Every naira entering by bank transfer depended on one webhook. If that delivery was lost, rejected, or failed after 9PSB's ten retries, the money sat in the customer's 9PSB wallet, absent from our ledger, and **nothing discovered it**: no sweep, no report, no alert. `transactions.reconciliation_status` / `last_requery_at` / `requery_attempts` exist and are written **only by bill vends**. The nightly reconciler reads `provider = "flutterwave"` rows and cannot compute amounts because `webhook_logs` stores none.

`walletTransactions()` — 9PSB's own authoritative list — was already implemented with **zero callers**. The same "built and never wired" pattern as `getCardTransactions` before the card-withdrawal reconciler.

**Built:** `inbound/fundingReconciler.ts` — per active `provider='psb'` account, fetch 9PSB's transaction list, identify credits, derive the same `psb_ref:<ref>` marker the webhook path writes, and report every credit with no matching ledger row. Wired on boot + hourly (`routes.ts`), plus `GET /api/admin/inbound-funding/reconcile` and an admin panel.

**It reports; it does not credit.** See §5.

## 4. Tests performed in this phase

Pure decision logic extracted to `inbound/psbLedgerEntry.ts` so it is testable without Postgres (the reconciler imports `../db`, which throws without `DATABASE_URL`).

| Test | Expected | Actual | Result |
|---|---|---|---|
| `data.message` array is found | entries returned | `[]` returned | **PASS** |
| Alternative envelope shapes accepted | entries returned | as expected | **PASS** |
| **Unrecognised envelope ⇒ `null`, not `[]`** | caller reports an error | `null` | **PASS** |
| Credit spellings recognised (`CREDIT`/`C`/`CR`/`Credit`) | true | true | **PASS** |
| Debit spellings refused | false | false | **PASS** |
| **Unlabelled entry is NOT a credit** | false | false | **PASS** |
| **Explicit debit wins when both markers present** | false | false | **PASS** |
| Only session-reference keys accepted | ref returned | as expected | **PASS** |
| **No identifiable reference ⇒ `null`** (never match on amount) | null | null | **PASS** |
| Blank/whitespace reference refused | null | null | **PASS** |
| Numeric reference tolerated, trimmed | string | string | **PASS** |
| Session id preferred over other candidates | session id | session id | **PASS** |

**12 tests, 12 passing.** Full suite: **8052 passing**, `pnpm run verify` green.

### Mutation-verified

Every assertion was checked by reverting the property it protects. 5 of 6 mutations were caught on the first attempt; **one was not**, and that finding is recorded rather than hidden:

- "debit check removed" was **NOT CAUGHT**. The test used `{ type: "D", reference: "CREDIT-123" }`, but `reference` is not one of the fields `isCreditEntry` inspects, so deleting the debit branch still returned `false` and the test passed while protecting nothing. Rewritten to `{ type: "D", transactionType: "CREDIT" }` and two similar pairs; now caught.

## 5. Why the reconciler reports instead of crediting — a sandbox limitation, documented

Crediting from a `wallet_transactions` entry is only safe if the entry can be tied to the **same** idempotency marker the webhook path uses: `psb_ref:<sessionRef>`, protected by `uniq_transactions_credit_marker`. If the reconciler derived its reference from a different key, it would write a different marker, the unique index would not fire, and a webhook arriving later would credit the same money **twice**.

**The entry shape is unverified.** Every sandbox account returns an empty list, because no inbound funding has ever occurred on this deployment. There is no test inflow to inspect, so the reference key is an *inference from documentation*, not a fact.

Per the brief's own rule — document the limitation rather than pretend it was verified — the sweep does the provably safe half: it asks, compares, and reports loudly. That converts "silently lost forever" into "visible within the hour" and moves no money on a guess.

## 6. Tests NOT performed, and why

Stated plainly rather than implied.

| Brief item | Status | Reason |
|---|---|---|
| §3 successful inbound funding end-to-end | **NOT DONE** | **No way to originate an inbound transfer in the sandbox.** `psbWebhookSimulator.ts` deliberately builds no credit payload — its own tests assert "money is not simulatable, by construction", so hand-crafting a credit body would be the "hardcoded webhook payload as a substitute for provider testing" the brief forbids. Requires 9PSB to push a sandbox test credit |
| §4 duplicate webhooks | **PRE-EXISTING COVERAGE** | `inbound-credit-quarantine.test.ts:368` proves a redelivered ref does not credit again. Not re-verified against a live sandbox delivery |
| §5 delayed webhooks | **NOT DONE** | Needs a real delivery to delay |
| §6 out-of-order events | **NOT DONE** | Needs ≥2 real events for one inflow |
| §7 invalid/malicious webhooks | **PARTIAL** | Bad auth, unknown account, ambiguous account, unconfirmed amount and malformed payloads are covered by existing tests. **Wrong currency is NOT validated** — see §7 |
| §8 timeouts/restart | **PARTIAL** | `waasRequest` has a 30 s `AbortController` and classifies timeouts; no restart-during-processing test exists |
| §9 retry/dead-letter | **NOT DONE** | Blocked — see §7 |
| §10 reconciliation matrix | **PARTIAL** | Detection built and tested; the six provider-vs-us cases need a real inflow |

## 7. Remaining gaps, in priority order

1. **No payload is ever persisted, so nothing can be replayed.** `webhook_logs` has no payload column; `webhook_queue.payload` is trimmed to four fields and **nothing consumes the table** — the "processor" only marks rows stuck >10 min as failed. Recovery depends entirely on 9PSB re-sending. **This blocks the whole of §9**: retry and dead-letter are impossible without the body. The fix is a durable inbox for inbound webhooks, modelled on `card_webhook_events` (which stores `raw_payload jsonb` and works). **This is the next task.**
2. **Currency is unchecked for 9PSB inflows** — hardcoded `"NGN"` for SHORT bodies and defaulted for LONG, with no downstream comparison. Flutterwave's provider does refuse non-NGN. Small, testable, not yet done.
3. **The mutex release is a retry amplifier.** Every failure renames `event_ref` to `released:<ts>:<ref>` to free it for a provider retry, so a persistently failing credit is redelivered until 9PSB gives up, and `released:%` rows accumulate with no cleanup.
4. **No replay/timestamp binding on the webhook auth.** A static, body-independent Basic credential; a captured request is replayable indefinitely. The only defence against a duplicate *credit* is the idempotency marker — and the mutex key is deliberately released on failure paths.
5. **No IP allowlist in practice.** `webhookIpAllowlist` is a no-op unless `WEBHOOK_IP_ALLOWLIST_ENABLED=true`. Combined with (4), the credential is the sole control.
6. **No success-side audit event.** A completed inbound credit writes no `security_events` row — only the ledger row, the `webhook_logs` status and a console line.
7. **Fee revenue is not atomic with the credit.** `recordRevenue` runs after the credit transaction commits.
8. **The Swerv unprocessed-event question is still open.** 13 of 33 events show a non-`processed` status; distinguishing "intentionally ignored" from "unexpectedly dropped" needs the per-row `process_status` breakdown. Not done this phase.

## 8. Classification

**9PSB inbound funding: NOT READY.**

Not *Sandbox Verified*, and the honest reason is that the single most important test — one real inbound credit travelling the full path — **cannot be performed**: the 9PSB sandbox offers no way to originate an inbound transfer from our side, and fabricating the payload would prove only that our own fixture parses.

What *is* established: the code paths are sound and adversarially tested at unit level; the amount is provider-confirmed rather than trusted; idempotency is enforced by two database constraints; unattributable money is quarantined; and a lost credit is now detectable within the hour instead of never.

## 9. What is required to reach SANDBOX VERIFIED

1. **Ask 9PSB to push one sandbox inbound credit** to a known NUBAN (e.g. `1100095030`). This is the unblocking item and it costs nothing — sandbox money. From that single delivery we get: the real webhook body, the real `wallet_transactions` entry shape, and therefore the reference key needed to promote the reconciler to safe auto-credit.
2. Build the durable inbound inbox (gap 1), then retry + dead-letter + replay on top of it.
3. Add currency validation (gap 2).
4. Re-run §4 duplicate/§5 delayed/§6 out-of-order against real deliveries, replaying the stored payload.
5. Then, and only then: **SANDBOX VERIFIED — NOT PRODUCTION VERIFIED**.

Production verification remains a separate exercise after live credentials arrive, per §3 of the brief.

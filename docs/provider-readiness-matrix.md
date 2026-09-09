# Provider readiness matrix

**Date:** 9 September 2026 · **Commit:** `263d5093` + this change
**Rule:** a cell is `YES` only if it was actually exercised. "The code exists" is `NO`.
**Labels:** `SBX` = Verified in Sandbox — Not Yet Verified in Production. `PRD` = Verified in Production.

---

## 1. Is any customer money at risk?

**No.** `PRD` — established by reading the production database directly.

Every naira in the system was created internally. There has been **no inbound bank funding at all**:

| Origin of every credit | Amount |
|---|---|
| `credit` — "System Adjustment" / "Admin credit" / "Reversal Settlement" | ₦110,000 |
| `transfer_in` — internal user-to-user, each matched by a `transfer_out` of the same amount and timestamp | ₦2,000 |
| `bill_refund` — money returned after failed vends | ₦65,431 |

Every `gateway_transaction_reference` on those rows is **empty**. The single outbound `bank_transfer`
(₦1,010, 28 June) has a matching `reversal` of ₦1,010, so it netted to zero.

Current state: **16 users, 6 wallets holding ₦62,425.30 — all of it internally created test credit.**

- Transactions not in a terminal state: **0**
- Card withdrawals not terminal: **0**
- Cards stuck in a pending provider state: **1** (`freeze_pending`, see §4)

So the deployment is *self-consistently sandbox*: no real money entered, none left, nothing is stuck
holding customer funds.

## 2. Which production transactions touched sandbox?

**All of them.** Every provider call this deployment has ever made went to a sandbox host.

| Provider | Feature | Host actually used | Evidence |
|---|---|---|---|
| Swerv | card issuing, funding, withdrawal, freeze | `sandbox.swervpay.co` | `PRD` — production credentials authenticate against sandbox and return the customer's card with `balance=2.11` matching our DB; `api.swervpay.co` answers `failed to authenticate` |
| 9PSB WAaS | wallet, virtual accounts, transfers | `http://102.216.128.75:9090` | `PRD` — a hardcoded `SANDBOX_HOST_MARKER`, over plaintext HTTP |
| 9PSB VAS | airtime, data, cable, electricity | same sandbox IP | `PRD` — `PSB_VAS_BASE_URL` unset, falls back to `PSB_BASE_URL` |
| VTPass | airtime, data, cable, electricity | `sandbox.vtpass.com` | `PRD` — `VTPASS_BASE_URL` unset, code default |
| Flutterwave | card/ATM funding fallback | `api.flutterwave.com` | one host for both; mode is decided by the key prefix. **Not verified either way** |

Consequence in the data: **37 bill refunds totalling ₦65,431 against 21 completed vends.** The
sandbox cannot vend, so nearly every bill purchase failed and refunded.

## 3. The matrix

| | Swerv (cards) | 9PSB WAaS (wallet) | 9PSB VAS (bills) | VTPass (bills) | Flutterwave |
|---|---|---|---|---|---|
| Sandbox configured | **YES** | **YES** | **YES** | **YES** | NO — no test key |
| Sandbox integration tested | PARTIAL | NO | NO | NO | NO |
| Webhooks tested | **YES** `SBX` — 33 events, all signature-verified | NO — none ever received | NO | NO — none ever received | NO |
| Idempotency tested | **YES** `SBX` — 42 `idempotency_keys` rows, scope `card.withdraw` | NO | NO | NO | NO |
| Failure handling tested | **YES** `SBX` — 6 `WITHDRAW/FAILED` released their holds correctly | NO | PARTIAL — 37 refunds prove the refund path works | PARTIAL | NO |
| Reconciliation tested | **YES** `SBX` — reconciler settles from the issuer ledger | NO — columns exist, all NULL | NO | NO | NO |
| Ledger verified | **YES** `SBX` — withdrawal credited ₦1,379 once, exactly once | NO | PARTIAL | PARTIAL | NO |
| Production credentials available | **NO** — the keys we hold are sandbox-only | UNKNOWN — ask 9PSB | UNKNOWN | UNKNOWN | UNKNOWN |
| Production endpoint verified | NO | NO | NO | NO | NO |
| Live transaction verified | NO | NO | NO | NO | NO |
| **Production-ready** | **NO** | **NO** | **NO** | **NO** | **NO** |

### Signature authentication — the one thing genuinely proven

`webhook_logs` contains 4 `rejected_bad_auth` rows for forged 9PSB receipts and 1 for Flutterwave.
Forged webhooks are rejected and audited. `SBX`

### Webhook processing gap — a real finding

Of 33 Swerv webhook events received, **13 were never processed**:

| Event type | Received | Processed | Unprocessed |
|---|---|---|---|
| `card.transaction` | 15 | 10 | **5** |
| `card.created` | 6 | 1 | **5** |
| `card.updated` | 4 | 4 | 0 |
| `customer.updated` | 4 | 0 | **4** |
| `customer.created` | 4 | 1 | 3 |

Some of these are legitimately ignored (a `customer.updated` we have no use for). Distinguishing
"ignored on purpose" from "silently dropped" requires reading `process_status` per row, and there is
**no retry or dead-letter path in operation** — `webhook_queue` exists with **0 rows**. This is the
top item in §5 of the reliability audit.

## 4. Problem A vs Problem B, per finding

**Problem A — our bug, fixable and testable in sandbox:**

| Finding | Status |
|---|---|
| Readiness could not see an unset provider URL | **FIXED** — PR #471, `PRD` verified: readiness now names Swerv and VTPass |
| Audit trail recorded `POST /cards/{id}/block`, which the issuer 404s | **FIXED** — PR #472 |
| Freeze wording delegated risk to the customer | **FIXED** — PR #472, OTA published |
| Card withdrawal holds could stack on retry | **FIXED** — PR #470 |
| Error shake fired once per session; `PinStepUp` could lock out on a 2nd wrong PIN | **FIXED** — PR #469 |
| Sandbox selected by accident and by intent through the same mechanism | **FIXED** — this change, `PROVIDER_ENV` |
| No webhook retry / dead-letter in operation | **OPEN** — testable in sandbox |
| No reconciliation for wallet, transfers, bills, card funding | **OPEN** — testable in sandbox |
| No metrics or alerting | **OPEN** |

**Problem B — waiting on credentials, not on code:**

| Finding | Note |
|---|---|
| Card freeze never applies | The issuer accepts `POST /cards/{id}/freeze` ("processing") and leaves the card `status: ACTIVE, freeze: false`. Our code correctly refuses to display "Frozen". **Cannot be fixed by us and cannot be validated in sandbox** — a sandbox limitation, documented, not verified |
| Bill vends fail | The sandbox cannot vend. The refund path is proven; the vend path is not |
| Live endpoints unverified | Requires live credentials |

## 5. Going live is a key swap

`PROVIDER_ENV` declares the environment. Unset or `sandbox` → sandbox hosts, which is today's exact
behaviour. `PROVIDER_ENV=live` → live hosts for every provider, with **no per-provider URL to set**.

If `live` is declared and any provider still resolves to a sandbox host, that provider **refuses the
call** with an error naming the variable, the value to set, and the sandbox alternative. Production
can no longer silently fall back.

So the live switch is:

```
PROVIDER_ENV=live
SWERV_SECRET_KEY / SWERV_BUSINESS_ID / SWERV_PUBLIC_KEY   → live values
VTPASS_API_KEY / VTPASS_PUBLIC_KEY / VTPASS_SECRET_KEY     → live values
PSB_BASE_URL / PSB_VAS_BASE_URL                            → live 9PSB hosts (https)
PSB_WAAS_* / PSB_VAS_*                                     → live values
FLW_SECRET_KEY                                             → FLWSECK- (not _TEST)
```

`/api/diag/readiness` reports `providerEnvironment.declared` and per-provider resolution, so the
switch is verifiable from outside the container before any customer touches it.

## 6. Final controlled tests required before opening each feature

To be run **after** sandbox validation is complete and live keys are in place. Smallest amount that
proves the path, once each.

| Feature | Controlled live test | What must be checked |
|---|---|---|
| Wallet funding | one inbound transfer, smallest practical | webhook received + signature verified + ledger credited once + balance correct |
| Bank transfer out | one transfer, smallest practical | provider debit + ledger + no duplicate on retry |
| Airtime | one smallest denomination | vend succeeds (not refunded) + ledger + requery agrees |
| Cable / electricity | one smallest package | token/receipt returned + ledger |
| Card issuance | one card | card exists at issuer + fee charged once |
| Card funding | $1 | issuer balance matches ours |
| Card withdrawal | $1 | webhook settles + wallet credited once + reconciler finds nothing to do |
| Card freeze | one freeze | **issuer reports `freeze: true`** — the check that fails in sandbox today |

Each with `providerEnvironment.consistent: true`, then reconciliation run manually to confirm it
reports zero discrepancies.

## 7. What is NOT yet done

Stated plainly rather than implied:

- The full sandbox reliability suite in §1 of the brief — duplicate webhooks, delayed webhooks,
  out-of-order events, timeouts, server-restart — is **not written**. Card withdrawal has some of this
  through its existing tests; no other flow does.
- Webhook retry / dead-letter processing: **not built**.
- Reconciliation for wallet, transfers, bills, card funding: **not built**.
- Metrics and alerting: **not built**.

No cell in §3 was marked `YES` on the strength of code existing.

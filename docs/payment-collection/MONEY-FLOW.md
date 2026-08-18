# PulsePay Payment Collection — Bank Transfer / Virtual Account Money Flow

**Status:** Design for confirmation. **No implementation code written.**
**Scope:** collection by bank transfer into Flutterwave virtual accounts, verification, attribution,
crediting a PulsePay balance, settlement, and reconciliation.

Everything below is either read from this repository or cited from official Flutterwave
documentation. Where a capability is not documented, it is marked as a limitation rather than
designed around with an invention.

---

## 0. ⛔ One blocking ambiguity before any of this is built

The instruction reads: *"funds paid into the customer-specific virtual account … should ultimately
belong to the customer's balance in our platform."*

In this product there are **two different parties** that "customer" can mean, and they produce
different systems:

| Reading | "customer" = | Virtual account per | Balance credited | Verdict |
|---|---|---|---|---|
| **A** | the **merchant** (the business using Collect) | merchant | merchant's Collect balance | Consistent with everything agreed so far |
| **B** | the merchant's **end payer** | payer | payer's balance | This is a wallet product, not collections |
| **C** | a **consumer app user** | user | user's consumer wallet | **Would contradict existing code and prior instructions** |

**This document is written for Reading A** and must not be implemented until confirmed.

Reading C is called out because it is a live hazard, not a hypothetical: the consumer codebase
contains an explicit prohibition at `artifacts/api-server/src/webhooks/FlutterwaveInboundWebhook.ts:4-7`
stating Flutterwave must never be used for bank-transfer inflows to a NUBAN because 9PSB owns those.
Consumer NUBANs are provisioned via 9PSB (`virtual_accounts` table, `provisionPsbWallet`). Routing
Flutterwave bank inflows into consumer wallets would cross that boundary and contradict the standing
instruction to keep 9PSB out of Collect and Collect out of the consumer app.

A second, smaller ambiguity: *"our own Flutterwave-powered Microfinance Bank account."* The string
`"bank_name": "Flutterwave MFB"` appears in **three** different Flutterwave products' responses —
virtual accounts, payout subaccount wallets, and settlement destinations. Which one is meant is
recorded as `FLW-MFB-ACCOUNT-IDENTITY` in `EXTERNAL-DEPENDENCIES.md`.

---

## 1. Complete money flow

Accounting is double-entry. `Merchant Payable` is a **liability** — PulsePay owes the merchant.
Clearing accounts exist because collected cash and settled cash are not the same asset.

```
┌─ 1. PAYER ────────────────────────────────────────────────────────────────┐
│  Payer initiates an NIP transfer from their own bank to the NUBAN we      │
│  displayed. PulsePay is not in this leg and cannot observe it.            │
└────────────────────────────┬──────────────────────────────────────────────┘
                             ▼
┌─ 2. FLUTTERWAVE VIRTUAL ACCOUNT (bank: "Flutterwave MFB") ────────────────┐
│  Flutterwave receives the transfer, applies its own fee, and raises a     │
│  charge. Under/overpayments are auto-reversed by Flutterwave (§5.4).      │
└────────────────────────────┬──────────────────────────────────────────────┘
                             ▼
┌─ 3. PULSEPAY FLUTTERWAVE *COLLECTION* BALANCE ────────────────────────────┐
│  Funds are collected but NOT yet settled. Not withdrawable.               │
│  Flutterwave POSTs  event=charge.completed,                              │
│                     event.type=BANK_TRANSFER_TRANSACTION                  │
└────────────────────────────┬──────────────────────────────────────────────┘
                             ▼
      collect-api inbound webhook  →  the 5 gates in §3
                             ▼
┌─ 4. PULSEPAY LEDGER — on verified collection ─────────────────────────────┐
│   DR  FLW Collection Clearing        gross                                │
│   CR  Provider Fee Expense           provider fee (as reported)           │
│   CR  Platform Fee Revenue           PulsePay fee                         │
│   CR  Merchant Payable  ⟨merchant⟩   net                                  │
│                                                                            │
│  Merchant balance state: PENDING   (collected, not yet settled)            │
│  → merchant CANNOT be paid out from this. The cash is not ours yet.        │
└────────────────────────────┬──────────────────────────────────────────────┘
                             ▼
┌─ 5. FLUTTERWAVE SETTLEMENT CYCLE ────────────── ⚠ LIVE MODE ONLY ─────────┐
│  Flutterwave settles the collection balance to the configured destination: │
│  a linked bank account, or the F4B / MFB payout balance.                   │
│  Timing varies by method and is subject to a minimum threshold.            │
└────────────────────────────┬──────────────────────────────────────────────┘
                             ▼
┌─ 6. PULSEPAY LEDGER — on settlement observed ─────────────────────────────┐
│   DR  FLW Settled Cash (MFB)         net settled                          │
│   CR  FLW Collection Clearing        net settled                          │
│   (stamp duty / VAT recorded as reported, never recomputed)               │
│                                                                            │
│  Merchant balance state: PENDING → AVAILABLE                               │
│  Clearing account should trend to zero. A persistent balance = a defect.   │
└────────────────────────────┬──────────────────────────────────────────────┘
                             ▼
┌─ 7. MERCHANT PAYOUT  (POST /v3/transfers) ───── ⚠ needs static egress IP ─┐
│   DR  Merchant Payable  ⟨merchant⟩   requested                            │
│   CR  FLW Settled Cash               actual debit (incl. fee + VAT)       │
│   CR  Payout Fee Revenue / Expense   difference                           │
│  Transfer status NEW → PENDING → SUCCESSFUL | FAILED.                     │
│  FAILED reverses the payable with a compensating entry, never a mutation.  │
└───────────────────────────────────────────────────────────────────────────┘
```

**The load-bearing invariant:** a merchant is never paid from money that has not settled. Steps 4 and
6 are separate ledger events precisely so `PENDING` and `AVAILABLE` cannot be conflated.

---

## 2. Flutterwave products and endpoints required

| Purpose | Endpoint | Notes |
|---|---|---|
| Create dynamic VA | `POST /v3/virtual-account-numbers` | `amount` > 0, `email`, `tx_ref`; expires; **no BVN** |
| Create static VA | `POST /v3/virtual-account-numbers` + `is_permanent: true` | **requires `bvn` or `nin`** |
| Create static VAs in bulk | `POST /v3/bulk-virtual-account-numbers` | async → `batch_id` |
| Retrieve bulk batch | `GET /v3/bulk-virtual-account-numbers/{batch_id}` | |
| **Verify a collection** | `GET /v3/transactions/{id}/verify` or `GET /v3/transactions/verify_by_reference?tx_ref=` | the authority for value |
| Reconciliation pull | `GET /v3/transactions` (list, date-filtered) | detects **missing** events |
| Settlement read | `GET /v3/settlements` (v3) / `GET /settlements` (v4) | live-only data |
| Merchant payout | `POST /v3/transfers` (`debit_subaccount` if PSA) | needs IP whitelisting |
| Payout status | `GET /v3/transfers/{id}` | |
| Validate merchant bank account | account-resolve endpoint | before enabling payouts |
| Bank list | banks endpoint | for payout destination codes |

Both verify variants already exist in this repository at `flutterwave.ts:304` and `:313` and can be
mirrored (not imported — `collect-api` is a separate service).

### 2.1 Dynamic vs static — and why the choice is not cosmetic

| | Dynamic VA | Static VA |
|---|---|---|
| Lifetime | expires (≈1 hour in the documented example) | permanent |
| BVN/NIN | **not required** | **required** |
| `amount` | fixed per account, > 0 | optional; `0.00` when unset |
| `tx_ref` | unique per payment | **one fixed value reused on every inflow** |
| Fits | one-off checkout | recurring "pay us anytime" per merchant |

**The `tx_ref` difference is a correctness trap.** On a static account the same `tx_ref` returns on
*every* transfer into it. Deduplicating on `tx_ref` would therefore treat the merchant's second
genuine payment as a replay of the first and silently drop it. Idempotency must key on the
**per-transaction** identifiers `data.id` / `flw_ref`, with `tx_ref` used only for *attribution*.
See §4.2.

### 2.2 The static-VA identity problem

Static accounts require a BVN or NIN — an identifier belonging to a **natural person**. A business
does not have one. Under Reading A, a per-merchant static VA therefore needs a director's BVN/NIN,
which raises consent, data-protection and encryption-at-rest questions, and means a merchant cannot
self-serve a static account without submitting director identity.

Recorded as `FLW-VA-STATIC-IDENTITY`. **Recommended default: dynamic VA per payment**, which needs no
BVN at all, with static VAs offered only after the identity question is answered.

---

## 3. How we know a payment is genuinely successful

Five gates. All five must pass. Any failure credits nothing.

```
GATE 1  Signature verification, fail closed
        Absent header or absent configured secret ⇒ 401. Timing-safe comparison.

GATE 2  Deduplicate on the provider's per-transaction id
        UNIQUE (provider, provider_event_id) used as a database mutex.
        Held for terminal outcomes; RELEASED on failure so a provider retry
        can reprocess rather than being answered "duplicate, success".

GATE 3  Server-to-server verification — the only authority for value
        GET /v3/transactions/{id}/verify   (or verify_by_reference)
        The webhook body is NEVER trusted for amount. There is deliberately
        no `?? webhookAmount` fallback.

GATE 4  Four-way match, all from the VERIFIED payload
          status    == successful
          amount    == expected   (exact integer minor units)
          currency  == expected
          reference == expected
        Any mismatch ⇒ no credit, raise a compliance event.

GATE 5  Exactly-once state transition
        Row lock on the target balance + a partial unique index on the credit
        marker, so a race cannot double-credit even if Gate 2 is bypassed.
```

**Explicitly not evidence of success:** the webhook body alone; a customer landing on a success or
redirect URL; a frontend callback; a timeout. A timeout is `provider_status_unknown` and is resolved
by verification, never by assumption.

Gates 1–5 mirror the pipeline already proven in `handleInboundWebhook.ts`, including the
release-on-failure behaviour at lines 213–233, which exists because a permanently held mutex once
caused deposits to be silently lost when the provider's retry was answered "duplicate".

---

## 4. Attribution — linking an inflow to the right merchant

### 4.1 Two deterministic paths, no guessing

```
Dynamic VA  →  webhook data.tx_ref  →  collect.payments.reference
               (VA was created FOR one payment; the mapping is 1:1)

Static VA   →  webhook destination account number  →  collect.virtual_accounts.account_number
               →  business_id
```

Both are exact-equality lookups. **No narration parsing, no sender-name matching, no amount-based
guessing** — consistent with the existing `resolveUserId` implementation, which deliberately does
none of those things.

Additionally, the verified payload's `tx_ref` is compared against the `tx_ref` we were sent. A
mismatch is rejected. The existing `FlutterwaveInboundWebhook.confirm()` already does exactly this,
because Flutterwave's `verif-hash` is a static header not cryptographically bound to the body, so a
body pairing one transaction's id with another's reference must not be trusted.

### 4.2 Idempotency key selection

| VA type | Dedupe on | Attribute on |
|---|---|---|
| Dynamic | `data.id` (and `flw_ref`) | `tx_ref` |
| Static | `data.id` (and `flw_ref`) — **never `tx_ref`** | account number |

Store `flw_ref` on every transaction row. Flutterwave documents it as the NIP session id used to
reconcile transactions, and it is what a bank or Flutterwave support will ask for in a dispute.

### 4.3 When attribution fails

An unattributable inflow must never be silently dropped. Required behaviour:

1. No credit.
2. Persist the event in an `unattributed_inflows` table with the full masked payload.
3. Release the dedupe mutex so a retry can reprocess.
4. **Raise an alert and surface it in the admin panel as an actionable queue.**

Step 4 is where the consumer implementation stops short: an unattributable 9PSB credit today produces
only a log line and a `released:` row, with no alert, ticket, or queue. That gap is not replicated.

### 4.4 Schema hazards found in the consumer implementation — not to be repeated

| Consumer defect | Collect requirement |
|---|---|
| `virtual_accounts.account_number` has **no index and no unique constraint**, yet is the hot attribution key | indexed **and** UNIQUE per `(provider, environment, account_number)` |
| No unique constraint on one-VA-per-user; enforced only by advisory lock | DB constraint, not procedure alone |
| No provider discriminator or provider-customer-id column | both present |
| `isActive` written but never consulted on attribution | status honoured in the lookup |
| `platform_revenue.referenceId` not unique → a re-credit double-counts revenue | unique per `(type, reference)` |
| `webhook_logs` stores no amount → amount discrepancies structurally undetectable | amount + currency persisted on every event |
| Ledger row records only **net**; gross recoverable only by joining revenue | gross, fee and net all recorded on the transaction |

---

## 5. Reconciliation

The existing nightly job (`routes.ts:1633-1727`) is not a usable model: it hard-codes
`webhookTotal = 0` with the comment that amounts are not stored, compares only counts, and looks at a
single provider. Amount drift cannot be detected by it. Collect needs a real one.

### 5.1 Four detections required

| Detect | Method |
|---|---|
| **Missing** — money arrived, no webhook | Pull `GET /v3/transactions` for the window; any provider transaction with no local record is a miss. This is the only detection that does not depend on the provider having successfully called us. |
| **Duplicated** | Group local transactions by `flw_ref` / provider id; more than one credit per provider transaction is a defect. Guarded by the partial unique index, audited here. |
| **Reversed** | Flutterwave auto-reverses under/overpayments (§5.4). Reconcile reversal events against original credits and post compensating entries. |
| **Disputed / chargeback** | Ingest dispute events and mirror provider state into a `disputes` table; hold the affected merchant payable. |

### 5.2 Invariants asserted on every run

```
FLW Collection Clearing  →  trends to zero as settlements land
Σ Merchant Payable(AVAILABLE) + Platform Revenue − in-flight payouts
                         ==  FLW Settled Cash (MFB balance)
Σ ledger DR              ==  Σ ledger CR         (per currency)
every transaction        has exactly one credit entry
```

A breach raises a **compliance event that alerts**. It is never auto-corrected. Corrections are
compensating entries; historical rows are never mutated.

### 5.3 Pending-payment sweep

Payments non-terminal past a threshold are re-verified against the provider. Any disagreement is
surfaced, not overwritten. This is mandatory because Flutterwave's retry budget is thin — 3 attempts
at 30-minute intervals, and retries must be enabled on the dashboard.

### 5.4 Under/overpayment — provider-handled, but we must model it

Flutterwave documents that a payer sending **less** than the transaction amount has the transfer
**automatically reversed**, and sending **more** results in the excess being reversed after the
transaction amount is processed.

Consequences we must handle rather than be surprised by:
- Reversals are a **normal, expected event**, not an exception.
- A reversal may arrive after we have already credited. Reversal handling must be idempotent and must
  post a compensating entry rather than deleting the credit.
- A merchant balance can therefore legitimately decrease. `AVAILABLE` must be re-checked at payout
  time, not trusted from a cached figure.

### 5.5 Fee treatment

The VA webhook reports `amount`, `charged_amount` and `app_fee` separately — in the documented
example a payer sends 102 to settle a transaction of 100 with a fee of 2. All three are persisted.
**Provider-reported fees are recorded as reported and never recomputed.** PulsePay's own fee is
calculated server-side by the fee engine and recorded separately, so gross, provider fee, platform fee
and net are all independently auditable without a join.

---

## 6. Compatibility with the existing adapter architecture

Collect keeps the *shape* of the existing provider seam without importing it, because `collect-api` is
a separate service and `artifacts/api-server` is not to be modified while mobile PR #191 is open.

Mirrored deliberately:
- `InboundWebhookProvider`'s four-method contract — `authenticate` / `parse` / `confirm` / `ack` —
  with all money-dangerous logic centralised in one handler rather than per provider.
- The `UnsupportedOperationError` convention: a capability that is not confirmed is **absent** from
  `capabilities()`, and calling it yields `501` naming the requirement. No silent failure.
- Normalisation at the boundary: no Flutterwave field name, status string or type crosses into the
  core. `payment_type: "bank_transfer"` becomes PulsePay's own `bank_transfer` method enum.
- Exact-minor-unit comparison helpers rather than ad-hoc equality.

New collection operations (`createVirtualAccount`, `verifyCollection`, `listProviderTransactions`)
are added to `CollectionProvider` — PulsePay's own interface — not to the consumer's
`IPaymentProvider`, which is shaped around consumer wallets and virtual cards.

---

## 7. Credentials

All via environment variables, per environment, never committed, never returned by any API, never sent
to a browser. Full register in `EXTERNAL-DEPENDENCIES.md`.

```
COLLECT_FLW_SECRET_KEY        COLLECT_FLW_PUBLIC_KEY
COLLECT_FLW_ENCRYPTION_KEY    COLLECT_FLW_SECRET_HASH
COLLECT_FLW_BASE_URL          COLLECT_FLW_VA_BANK_CODE
COLLECT_APP_ENV               COLLECT_FLW_REFERENCE_PREFIX
```

`COLLECT_FLW_*` are **separate variables** from the consumer app's `FLW_*`. Reusing the consumer
credentials is prohibited. Because v3 has no distinct sandbox host, the key prefix is asserted to
match `COLLECT_APP_ENV` at boot and the process refuses to start on a mismatch.

---

## 8. Limitations found — stated, not designed around

| # | Limitation | Source | Consequence |
|---|---|---|---|
| 1 | **Settlement is live-mode only** | Flutterwave settlements documentation | The step 5 → 6 leg cannot be exercised in sandbox. A sandbox simulator drives the transition, structurally unable to run in production. No fabricated settlement figures. |
| 2 | **Static VAs require a BVN or NIN** | NGN virtual accounts documentation | A business has no BVN. Per-merchant static VAs need a director's identity. `FLW-VA-STATIC-IDENTITY`. |
| 3 | **Virtual accounts are NGN-only** | virtual accounts documentation | Bank transfer cannot serve USD/EUR/GBP. §16 multi-currency must route other currencies through other methods. Capability row, not a code branch. |
| 4 | **Static VA `tx_ref` is not per-payment** | static VA parameter definition | Dedupe must use `data.id` / `flw_ref`. Getting this wrong drops real payments. |
| 5 | **Under/overpayments are auto-reversed** | virtual accounts documentation | Reversals are routine and may post-date a credit. Must be idempotent and compensating. |
| 6 | Settlement membership may not be itemised | settlements documentation lists counts, not always members | `settlement_items` population depends on provider disclosure; where absent, reconciliation is at aggregate level and this is stated in the UI rather than faked. |
| 7 | Payouts require IP whitelisting | transfers documentation | `FLW-EGRESS-IP`. Payout records are persisted and queued in a `blocked_infrastructure` state — never silently dropped, never falsely marked paid. |
| 8 | v3 has no native idempotency header and no separate sandbox host | v3 vs v4 comparison | PulsePay owns idempotency entirely; environment isolation is enforced by prefix assertion. |

**Nothing in the requested flow is unsupported by Flutterwave.** Every leg maps to a documented
product. The limitations above are about *testability*, *identity requirements* and *correctness
traps* — not missing capability.

# Swerv (Swervpay) USD virtual cards

Status: **implemented against Swerv's published contract plus their direct confirmations,
sandbox-ready, not routed by default.** Card infrastructure, proactive KYC
synchronisation, customer-facing pricing and FX, the decline/fee taxonomy and the
authorise-then-confirm withdrawal flow are all in place. See
[Still open](#11-still-open-with-swerv) for the conflicts that remain deliberately
unresolved — **question 5 now has a working assumption the withdrawal flow depends on, and
should be confirmed with Swerv before production traffic.**

## Confirmed directly by Swerv, 2026-08-31

These take precedence over the documentation where they differ from it.

| # | Confirmation | Where it lands |
|---|---|---|
| 1 | **Card termination uses `POST`** | `POST /cards/{id}/terminate` — matches the OpenAPI document; the cURL sample showing `PUT` is a doc error and can be ignored |
| 2 | Webhook requirements confirmed | Shared-secret authentication and idempotency implemented as in §4. **The specific answers to "is there a per-delivery event id?" and "is HMAC available for standard events?" are still needed** — see §9 |
| 3 | **Card-transaction testing needs a live test account**, not sandbox | §8 splits the test plan accordingly; sandbox cannot simulate card transactions |
| 4 | **Access tokens expire after 1 hour** | `FALLBACK_TOKEN_TTL_MS` and `MAX_TOKEN_TTL_MS` in `SwervClient` are both one hour |
| 5 | **Visa and Mastercard for USD**; Verve for NGN | Both networks accepted. Mastercard USD is `LITE` per the Create Card page, and `LITE` is now supported because PulsePay holds the verified phone and document it requires |
| 6 | **Full KYC required for the USD virtual card** | The whole of §5 — proactive tiered KYC sync, and eligibility gated on it |

Everything below was written against
[Swerv's OpenAPI document](https://docs.swervpay.co/api-reference/openapi.json) and
[their card](https://docs.swervpay.co/card/introduction) and
[webhook](https://docs.swervpay.co/webhooks/card) references, not against assumed shapes.
That is the whole point: `docs/allawee-integration-gap.md` records what happened last
time a card issuer was integrated against guesses — every field of `POST /customers` was
rejected as unknown and no card was ever created. The provider's own component names
(`TypesCreateCardInput`, `TypesBusinessVirtualCard`, …) are preserved in
`payment/adapters/swerv/types.ts` so anyone can diff this code against the spec without
translating.

---

## 1. Architecture

```
PulsePay card routes / cards service
        ↓
card_provider_adapter.ts          ← resolves the issuer for THIS card
        ↓
PaymentProviderFactory            ← "swerv" → SwervAdapter
        ↓
SwervAdapter                      ← the only place Swerv semantics live
        ↓
SwervClient                       ← the only place that speaks HTTP to Swerv
        ↓
Swerv API
```

Inbound follows the same discipline:

```
POST /api/webhooks/swerv → webhooks/swervWebhook.ts → cards/lifecycle.reconcileCard
```

`routes.ts` holds a five-line delegate and nothing else. No Swerv URL, header, status
string or payload shape appears anywhere outside `payment/adapters/swerv/` and
`webhooks/swervWebhook.ts`.

### Files

| File | Role |
|---|---|
| `payment/adapters/swerv/types.ts` | Wire types transcribed from the OpenAPI document |
| `payment/adapters/swerv/SwervClient.ts` | Auth, token lifecycle, transport, error mapping |
| `payment/adapters/swerv/cardDetails.ts` | AES envelope decryption + redaction helpers |
| `payment/adapters/swerv/status.ts` | Status/type vocabulary mapping |
| `payment/adapters/swerv/amounts.ts` | Amount-unit conversion (see §6) |
| `payment/adapters/swerv/webhookEvents.ts` | Signature verification + event identity |
| `payment/adapters/SwervAdapter.ts` | `IPaymentProvider` implementation |
| `payment/providerCustomers.ts` | (user, provider) → provider customer id |
| `webhooks/swervWebhook.ts` | Idempotent inbound event handling |
| `cards/declineReasons.ts` | Decline taxonomy, billability, per-category actions |
| `cards/failurePolicy.ts` | Admin-configured fee, threshold, window, eligible categories |
| `cards/failures.ts` | Recording a failure, the fee, the counter, the freeze |
| `cards/feeRecovery.ts` | Settling arrears on a wallet credit, and restoring the card |
| `cards/withdrawal.ts` | Authorise-then-confirm withdrawal to the main NGN wallet |
| `migrate_swerv.ts` | Schema for multi-issuer provisioning |

### Adding a third issuer later

Implement the adapter, add the name to `ProviderName`, register it in
`PaymentProviderFactory`, add a case to `providerConfigured()`, and set
`PROVIDER_CARD_ISSUING_USD`. No change to the card service, the routes, the lifecycle
state machine, or either client. `providerConfigured()` is an exhaustive switch, so
forgetting it is a compile error — which is how adding Swerv was caught in
`compliance.ts` during this work.

---

## 2. The contract, as implemented

Base URLs — **sandbox is the default**, so an incomplete configuration reaches sandbox
and fails visibly rather than issuing a real card:

```
sandbox     https://sandbox.swervpay.co/api/v1     (default)
production  https://api.swervpay.co/api/v1         (must be set explicitly)
```

### Authentication

```
POST /auth
  Authorization: Basic base64("<businessId>:<secretKey>")
→ { access_token, token: { issued_at, expires_at, type } }
```

Every other call uses `Authorization: Bearer <access_token>`.

Three properties of this leg drive `SwervClient`:

- **`expires_at` is nullable in the spec.** Trusting a null treats the token as immortal;
  re-authenticating per call hammers a rate-limited endpoint. So there is a conservative
  10-minute fallback TTL, a 1-hour hard cap on any value Swerv does send, and a 60-second
  refresh margin. A value already in the past, or implausibly distant, falls back rather
  than being trusted.
- **Refresh is single-flight.** A card creation, a webhook and the reconciler can all
  discover an expired token in the same tick; concurrent callers share one `POST /auth`.
- **A 401 is recoverable exactly once.** The token is discarded and the original call
  retried a single time. Retrying repeatedly turns a wrong secret key into an infinite
  loop against the provider.

### Cards

| Call | Notes |
|---|---|
| `POST /cards` | Returns **only** `{ card_id, message }` — no PAN, CVV, expiry, balance or status |
| `GET /cards/{id}` | The full card object, including `encrypted_details` |
| `POST /cards/{id}/freeze` \| `/unfreeze` \| `/terminate` | Return `{ message }` only |
| `GET /cards/{id}/transactions` | Paginated; we request `page=1&limit=50` explicitly |
| `GET /cards/{id}/transactions/{transactionId}` | Single transaction |
| `PATCH /cards/{id}/pin` | NGN Verve only; four digits |
| `POST /cards/{id}/fund` \| `/withdraw` | Implemented but **gated off** — see §7 |

Supported currency/issuer/type combinations, validated locally before the call so an
unsupported pairing produces a clear error naming the alternatives:

| Currency | Issuer | Types |
|---|---|---|
| USD | VISA | DEFAULT, LITE, COOPERATE |
| USD | MASTERCARD | LITE only |
| NGN | VERVE | DEFAULT |

Defaults are `VISA` / `DEFAULT`, the only USD combination needing no extra identity
payload. `LITE` additionally requires `phone_number` and a document; `COOPERATE` requires
`rc_number`, `director_bvn` and `business_email`. The adapter refuses both with an
explanation rather than sending a request that will be rejected for an unreadable reason.

### Issuance is asynchronous

`POST /cards` returns an id, and Swerv's Set Card PIN page states that the `card.created`
webhook is what confirms issuance completed. So `createVirtualCard` reads the card back
and, if it is not ready, returns a **`pending`** DTO carrying the `card_id`.

It never throws after a successful creation. The card exists at Swerv at that point, and
discarding its id would orphan a real payment instrument. `pending` is already in
`VirtualCardStatus` and both PulsePay clients already render it as "Activating…".

### Customers

Swerv splits customer creation across two calls, and the split is not optional —
`POST /customers` accepts only name, email and country, with **no field for a BVN or date
of birth**:

```
POST /customers                 { firstname, lastname, email, country }
POST /customers/{id}/kyc        { tier: "1", information: { bvn, date_of_birth, phone_number, country } }
```

`SwervAdapter.createCustomer` performs both. If the KYC leg fails, the customer id is
still returned with status `PENDING` rather than throwing — throwing would lose the id and
the next attempt would create a duplicate customer at the provider.
`verifyCustomerAddress` submits the address through the same KYC endpoint and re-reads the
customer, so the returned status is Swerv's opinion rather than our assumption.

### Card details encryption

Per Swerv's card overview: AES (RijndaelManaged) / CBC / PKCS7 / 128-bit block, with
**key = the first 16 characters of the Business ID** and **IV = the last 16**. That is
`aes-128-cbc` in Node terms, and Node's default CBC padding is PKCS#7.

Note that key and IV are derived from the same string and, for a Business ID shorter than
32 characters, overlap — a 26-character id yields a key and IV sharing six bytes. That is
Swerv's design, reproduced exactly.

`cardDetails.test.ts` **encrypts with that scheme and decrypts it back**, which is the
only way to be confident the transcription is right before touching a sandbox.

Handling rules, enforced by tests: no decrypted value is ever interpolated into an error
message, `describeDecryptFailure` reports only shape information, and a decryption failure
still returns the card's status and balance — degrading to "details unavailable" is right,
making the card vanish from the customer's list is not.

PulsePay's existing storage rules apply on top: the PAN is encrypted at rest with
`KYC_ENCRYPTION_KEY`, and the CVV is never persisted (`migrate_card_pci.ts`).

---

## 3. Status mapping

Swerv reports card state across **two independent fields**:

```
status: string    — "ACTIVE" is the only value any documented sample shows
freeze: boolean   — whether the card is currently frozen
```

A frozen Swerv card is still `status: "ACTIVE"` with `freeze: true`. So the obvious
`normalizeProviderCardStatus(card.status)` reports a frozen card as spendable — and
`isUsable()` allows exactly `"active"`, so that mistake would let PulsePay fund and
transact on a card the issuer is blocking. Precedence in `mapSwervCardStatus`:

1. **Terminated wins over everything**, including `freeze: true`. Termination is terminal
   in PulsePay's state machine; reporting a terminated card as frozen would offer the
   customer an "Unfreeze" button for a card that no longer exists.
2. **`freeze: true` beats an ACTIVE status.**
3. A recognised settled status (and a provider-reported "frozen" still maps to frozen even
   when `freeze` is false — disagreement is resolved protectively).
4. A recognised in-progress status → `pending`.
5. **Anything else → `null`**, which the caller logs while changing nothing. An unknown
   status is never mapped to `active`.

Transaction statuses: `APPROVED`/`COMPLETED` → `SUCCESS`, `DECLINED` → `DECLINED`,
`FAILED` → `FAILED`, **`REVERSE` → `REVERSED`**, unknown → `UNKNOWN` (never `SUCCESS`).
Note the provider spells it `REVERSE`; a `=== "REVERSED"` check against the raw value would
never fire and a reversal would be recorded as a success.

---

## 4. Webhooks

Mounted at `POST /api/webhooks/swerv`, registered **before** the generic
`/api/webhooks/:provider` handler because Express matches in registration order.
Liveness probe at `GET /api/webhooks/swerv/ping`.

```
1. authenticate  (on the raw bytes, before parsing)
2. parse
3. claim         (INSERT the derived event key; a conflict means duplicate — stop)
4. process
5. record        (mark the claimed row processed / ignored / failed)
```

The claim happens **before** processing. The `card_webhook_events.event_key` UNIQUE index
is the mutex: two concurrent deliveries both try to insert, exactly one wins, and the
loser stops. Process-then-record is a read-then-write race that lets both through.

### Two authentication schemes

- **Standard events** carry a shared secret in `X-SWERV-SECRET`.
- **`card.contactless.activation`** — the one confidential event — is signed instead:
  `X-SWERV-Signature: t=<ts>,v1=<hex HMAC-SHA256>` over `<timestamp>.<rawBody>`, keyed by
  the webhook signing key, with a 5-minute freshness window.

Both fail closed: an unconfigured secret means reject, never allow. An absent raw body is
refused rather than verified as an empty one — `createHmac().update(undefined)` throws, and
a verifier treating "no body" as "nothing to check" would fail **open**.

### The idempotency problem, stated plainly

**Standard Swerv events contain no unique event identifier.** No `id` in the envelope, no
`X-SWERV-Event-Id` header. The only documented event with a stable id is the contactless
one. And a shared-secret header is replayable by construction — it is the same value on
every request.

So `deriveSwervEventKey` synthesises one, preferring in order: a real
`X-SWERV-Event-Id` → the envelope's `id` → the identifying fields of that event type → a
hash of the raw body. Keys are namespaced `swerv:<event>:<sha256 prefix>` so they cannot
collide with the Allawee keys already in the table, and carry no payload content.

The identity deliberately includes **mutable** fields:

- `card.transaction` includes `status`, because the same `reference` legitimately arrives
  as `APPROVED` and later `REVERSE`. Keying on reference alone would silently discard the
  reversal — money moves and the ledger never hears about it. This is the single most
  important assertion in the test suite.
- `card.updated` includes `balance`, because it fires on funding and `updated_at` has
  second granularity.
- State events include `status` and `updated_at`, so a genuine freeze → unfreeze → freeze
  sequence yields three keys while a replay of any one collides.

### Event handling

| Event | Effect |
|---|---|
| `card.created` | Backfill the card details async issuance could not supply (see below), then reconcile |
| `card.freezed`, `card.unfreezed`, `card.terminated` | `cards/lifecycle.reconcileCard(cardId)` |
| `card.updated` (fires on **funding**) | Refresh the card's balance from the provider's reported figure |
| `card.transaction` | Insert a `card_transactions` row with `provider_ref`, and adjust the card's own balance for settled movements |
| `card.charges` | Insert a `FEE` row — not recharged to the customer |
| `card.contactless.activation` | Acknowledged; the code is **never stored, logged or forwarded** |

Every handler first confirms the card is recorded as Swerv-issued. Matching on `card_id`
alone would let a Swerv-authenticated delivery act on an Allawee row that happened to share
an id — the same class of cross-provider confusion `provider_customers` exists to prevent.

### Backfilling card details after async issuance

`POST /cards` returns only a card id, so a card whose read-back is not ready is persisted
with a placeholder mask, no expiry and no stored PAN. Nothing else would ever replace those
values — `reconcileCard` writes only status columns, and `/reveal` reads the PAN from
`full_card_number_encrypted` — so without a backfill an asynchronously-issued card would
show `•••• •••• •••• ••••` with a blank expiry for its whole life, and reveal would fail
forever on a card that is real and spendable.

`card.created` therefore re-reads the card and fills the gaps. It only ever fills gaps: a
card whose details were captured at issuance is left alone, and a redelivery cannot
overwrite good data with worse. The PAN is encrypted with the same `encryptPii` the create
route uses, and the CVV is still never persisted.

### The card's own balance

Swerv fires `card.updated` on funding only, so `card.transaction` also adjusts
`virtual_cards.balance` for settled movements (`SUCCESS` and `REVERSED`; a `DECLINED` or
`FAILED` transaction moved no money). This is not cosmetic: `cards/withdrawal.ts` uses that
column as the atomic authority for how much may be withdrawn, so a stale-high balance
becomes the number a withdrawal is validated against the moment money movement is enabled.
The update is a relative, floored SQL expression, so concurrent events cannot lose one
another's effect and the balance cannot go negative.

State events delegate to the **reconciler**, not to `lifecycle.transition`. Two reasons:
`transition` would send a *new* freeze instruction to the provider in response to being
told the provider already froze it; and the payload cannot be trusted for the new state —
Swerv's documented sample for these events literally carries `"status": "STATUS"`.

### Response codes

The code says whether Swerv should try again, which means distinguishing a bad payload
from a broken dependency:

| Situation | Code | Reasoning |
|---|---|---|
| Authenticated and processed | 200 | — |
| Duplicate (claim already held) | 200 | Already handled; a retry must not re-apply it |
| Unauthenticated | 401 | Has not earned the right to be processed. Also logs a `webhook_signature_fail` security event, so probing the card provider's endpoint is visible |
| **Cannot record the event** | **503** | Infrastructure, not payload. Reachable for real: `runSwervMigrations` is non-fatal at boot, so if it fails every delivery fails on the claim insert — answering 200 there would suppress the retry and silently kill the pipeline |
| **Retryable processing failure** | **503** | The claim is released first, so the retry is not answered "duplicate". Classified from `PaymentError.retryable` and from Postgres condition codes, walking the `cause` chain because Drizzle wraps driver errors |
| Non-retryable processing failure | 200 | A malformed amount will be malformed on every redelivery; a 5xx buys an escalating retry storm for an event that can never succeed. Recorded as `process_status = 'failed'` |

---

## 5. Proactive KYC synchronisation

Swerv requires Full KYC for a USD card. Rather than starting that at the moment a
customer asks for one, PulsePay pushes each verified tier up to the issuer as soon as it
is approved — so by the time the customer taps "create card", they are already a verified
customer at Swerv.

```
PulsePay Tier 1 approved  →  create the Swerv customer + submit tier-1 identity
PulsePay Tier 2 approved  →  submit the full KYC Swerv requires
PulsePay Tier 3 approved  →  submit the verified address
Swerv reports the customer ready  →  the customer becomes card-eligible
User requests a USD card  →  issued immediately; no KYC from zero
```

### This is not a second KYC system

PulsePay's tiered KYC remains the only KYC system and the only authority. `cards/kycSync.ts`
verifies nothing, collects nothing and defines no tier — it reads what PulsePay has
already verified and forwards it. `limits.ts` is untouched and the module never writes
`users.kycTier`.

### Three rules that shape it

**Nothing unverified is ever presented as verified.** `buildVerifiedProfile` includes a
field only when PulsePay can show it was verified: the BVN only when `bvnVerified` is true
*and* `identityStatus` is `VERIFIED`, the identity document only from Tier 2 up, the
address only when the structured columns are populated.

The sharpest case is a sandbox `SIMULATED` identity. `POST /api/kyc/tier1` writes that
status when it grants Tier 1 in an environment where 9PSB is unavailable — so the customer
has `kycTier = 1` and a BVN nobody checked. That is **refused outright**, with its own
distinct reason code so it is not mistaken for a provider fault. The same applies to an
admin tier override: the tier is raised, the sync is queued, and the sync then declines to
send anything it cannot substantiate.

**A tier approval can never be broken by the card provider.** `enqueueCardKycSync` is
called from inside the requests and webhooks that grant tiers, and never throws. This
replaced two `setImmediate` blocks in `routes.ts` whose error handling was a
`console.warn` — a provider outage left customers silently unregistered with no record it
had been attempted and no retry until they happened to reach the next tier.

**At most one sync per tier, however many times approval is observed.** Tier approval
fires repeatedly for one customer: the 9PSB webhook and the hourly reconciler funnel
through the same `applyAccountUpgrade`, and a redelivered webhook re-runs it.
`UNIQUE (user_id, provider, tier)` plus an upsert that does nothing on conflict makes that
harmless.

### Where it hooks in

Only at genuine tier-*approval* points. The two self-healing `kycTier` writes in
`routes.ts` (which run on every `GET /api/auth/user`) are deliberately **not** hooked —
they repair derived state rather than approving anything, and hooking them would queue on
every request.

| Approval point | File |
|---|---|
| Tier 1, direct | `POST /api/kyc/tier1` |
| Tier 1, OTP flow | `POST /api/kyc/verify-otp` |
| Tier 2, synchronous approval | `POST /api/kyc/nin` |
| Tier 2/3, asynchronous approval | `applyAccountUpgrade` in `handleInboundWebhook.ts` — **one hook covering both the 9PSB webhook and the hourly reconciler**, since the reconciler deliberately applies its outcomes through the same function |
| Tier 3, admin approval | `POST /api/admin/kyc/review` |
| Admin tier override | `PATCH /api/admin/users/:userId/kyc` — queues every tier now held |

### The outbox

`card_kyc_sync`, drained by a `card-kyc-sync` cron job every five minutes (and on boot).
Five minutes rather than hourly because the point is for KYC to be at the issuer *before*
a card is requested; the queue is normally empty and the worker returns without a provider
call when it is.

**The row stores no KYC data** — only that tier N is due for this user. The payload is
rebuilt from the authoritative `users` columns at send time, with `decryptPii` called at
that moment, so the table can never become a second copy of a BVN and a stale row cannot
send stale identity. `describeProfileForLog` reports field *presence* for logging.

Retries reuse the card lifecycle's backoff (1, 5, 15, 60, 240 minutes, then every four
hours) up to 12 attempts before the row is abandoned for an operator. A *refusal* — an
unverifiable profile — is recorded as `skipped` rather than retried, because nothing the
provider does will make unverified data verified.

### Eligibility

`GET /api/cards/eligibility` and the gate inside `POST /api/cards/create` both call
`cardEligibilityFor`, which requires two independent things:

1. **PulsePay Tier 2** — full KYC, a verified government ID.
2. **The issuer's own readiness** — Swerv holds a customer for this user, we have
   delivered Tier 2 to it, and Swerv itself reports the customer card-ready.

Those are deliberately not collapsed. "We submitted Tier 2" is not "Swerv accepted it",
and treating them as one is how a customer gets told they are verified and then has their
card request rejected at the provider.

Unknown is also not refused. When Swerv has not yet given a verdict the answer is
`ISSUER_KYC_PENDING` — "still being processed" — and `ISSUER_KYC_REJECTED` is returned only
when Swerv actually said no. One of those messages tells a customer to wait; the other
tells them something is wrong with their documents.

| Code | Meaning |
|---|---|
| `ELIGIBLE` | May create the card |
| `KYC_TIER_REQUIRED` | Below Tier 2. The only case logged as a `kyc_bypass_attempt` |
| `ISSUER_CUSTOMER_MISSING` | Sync has not created the Swerv customer yet |
| `ISSUER_KYC_PENDING` | Submitted; Swerv has not confirmed |
| `ISSUER_KYC_REJECTED` | Swerv declined the customer |
| `ISSUER_NOT_CONFIGURED` | No issuer credentials |

Customer-facing messages never carry the issuer's own wording, which can echo submitted
KYC data back.

### Swerv's side of the conversation

`customer.*` webhooks are what actually open the gate. On receipt the customer is
**re-read from Swerv** rather than trusted from the payload — so a forged or replayed event
cannot mark somebody card-eligible, because the answer comes from an authenticated API
call.

---

## 6. Pricing and FX

### Pricing

| Item | Price | Source |
|---|---|---|
| USD card creation | **$3.00** | `CARD_ISSUANCE_FEE_USD` |
| USD monthly maintenance | **$1.50** per active card | `CARD_MAINTENANCE_FEE_USD` (was $0.50) |
| Card top-up | existing configuration | unchanged |
| Card withdrawal | existing configuration | unchanged |

These are PulsePay's prices to the customer, not Swerv's costs to PulsePay. Swerv bills its
own issuance and monthly figures, and the margin between them is a business matter that
deliberately does not live in `cards/fees.ts`. Fees are charged in naira at the configured
rate, so a rate change moves the naira figure without the constants changing.

"Active" follows the existing `MAINTENANCE_ELIGIBLE_STATUSES`: a frozen card still attracts
the fee because the issuer is still holding it open; a terminated one does not.

### FX — one system, one rate, both directions

All NGN↔USD conversion goes through `cards/fx.ts`, which reads the admin-configured
`card_settings` rows. There is no second rate, no card-specific rate, no
withdrawal-specific rate and no customer-supplied rate. The admin panel is the only place a
rate or fee is set.

```
Top-up:      NGN wallet → cards/fx.ts (admin rate + fee) → USD → Swerv fund
Withdrawal:  Swerv withdraw → USD → cards/fx.ts (admin rate + fee) → NGN wallet
```

**The Swerv adapter contains no FX logic at all.** It is handed a USD figure and passes it
on. Two pieces of arithmetic were removed to make that true: `card_provider_adapter
.withdrawFromCard` used to compute `amount × fxBaseRate` itself — in a shim with no access
to the configured fee — and now returns `void`, instructing the issuer and nothing more.

The customer can never enter or override a rate. Funding sends `expectedUsd` as a *check*
the server re-verifies, answering `FX_RATE_CHANGED` on drift rather than honouring a
client-supplied figure.

#### This changed withdrawal behaviour — deliberately

Withdrawal previously used `usdToNgnAtBase`: the wholesale rate with **no fee at all**.
Applying the configured conversion fee in both directions is what the pricing rules ask
for, so `quoteUsdToNgn` now does. Concretely, at ₦1,650 with a 1.5% configured fee, a $3
withdrawal credits **₦4,875.75** rather than ₦4,950, and the platform earns ₦74.25 it
previously did not.

The fee is **deducted from the proceeds rather than folded into the rate** — $10 at ₦1,700
is ₦17,000, and the fee comes off that. Hiding it inside the rate would mean the customer
could not be shown what they were charged, and the naira it earned could not be reconciled
against the conversion that produced it.

`usdToNgnAtBase` is retained and still fee-free, because a **reversal** must undo a
conversion at the rate it originally happened at. Applying the current fee to a reversal
would make it a small unintended FX trade — the defect the `fx_*` snapshot columns exist to
prevent.

Every withdrawal now records the same FX snapshot columns funding does
(`fx_base_rate`, `fx_markup_rate`, `fx_spread_ngn`, `source_amount_ngn`) and books the fee
through `recordRevenue("card_fx_spread", …)`, so both directions of a conversion land in
one place and can be reconciled together.

#### One calculation, everywhere

The figure the customer is shown, the figure credited to their wallet, the figure in
`card_transactions` and the figure in the admin FX ledger are all one call into
`cards/fx.ts`. `withdrawFromCard` returns the realised quote so the route can display
exactly what was applied. `GET /api/cards/:cardId/withdraw/preview` quotes through the same
function, so a preview and a ledger row cannot disagree by construction.

---

## 6a. Withdrawal: authorise, then confirm

```
USD virtual card → Swerv withdrawal → PulsePay FX → customer's main NGN wallet
```

No second wallet, no withdrawal balance, no bank transfer. The proceeds land in the wallet
the customer already has.

### The two events

| Step | What happens | What the customer has |
|---|---|---|
| **Authorise** | Validate → atomically debit the card balance (this **is** the hold) → write a `PENDING` `card_withdrawals` row and a `PENDING` `card_transactions` row with the FX snapshot → instruct the issuer | Card balance reduced. **No naira yet.** |
| **Confirm** | The issuer's settling event arrives → claim the row → credit the main NGN wallet → settle both ledger rows | Naira in their wallet |

For an issuer that settles synchronously (Allawee) both steps run inside the one request and
nothing observable changes. For Swerv, step 2 is the `card.transaction` webhook.

Which applies is read from the adapter's `withdrawalSettlement` declaration, so
`cards/withdrawal.ts` never branches on a provider's name. Omitting the declaration means
`SYNCHRONOUS`, which is the historical behaviour.

### Three outcomes, not two

| Issuer result | Hold | Why |
|---|---|---|
| Refused | **Released** — card balance restored | The funds definitely did not move |
| Confirmed | Converted to a wallet credit | The funds moved |
| Timeout / abort / reset | **Retained**, status `NEEDS_REVIEW` | We do not know |

The third row is the one that matters. Releasing a hold on a withdrawal the issuer actually
executed hands the customer back a balance that is already gone, and the same dollars can
then be withdrawn twice — that creates money. Retaining it leaves the customer temporarily
short of a balance they own, which is recoverable. Those costs are not symmetric, so the
indeterminate case takes the recoverable error.

The 15-minute sweeper escalates withdrawals that were never confirmed. It does **not**
release their holds, for the same reason: silence from an issuer is not evidence.

### One in-flight withdrawal per card

`card_withdrawals_one_pending_per_card_idx`, a partial unique index. Load-bearing, not
hygiene: Swerv's withdraw call returns no reference, so the confirming webhook can only be
matched back by card + amount — ambiguous the moment two are in flight on one card. The
index makes that state unreachable instead of resolving it by guesswork, and it is also what
makes "no conflicting pending withdrawal" a database guarantee rather than a check that
races. See open question 5: a reference in the response would let this be relaxed.

### The rate is locked at authorisation

Quoted once, stored on the row, honoured at confirmation. If an operator changes the rate
while a withdrawal is in flight, the customer is still paid what they were shown — otherwise
the number on the confirmation screen was a guess. The customer supplies none of these
figures and cannot override them.

### A failed withdrawal is not a decline the customer pays for

The settlement path deliberately does **not** call `recordCardFailure`. The $1.00
failed-transaction fee exists for declined *spend* — a merchant authorisation Swerv may have
charged us for. A withdrawal PulsePay instructed and Swerv refused is our request failing,
and billing the customer for it would be charging them for our own instruction.

### Policy middlewares on the route

`enforceKycLimits`, `enforceComplianceLimits` and
`enforceFraudControls("card.withdraw", …)` are applied. Two deliberate details:

- `enforceKycLimits` reads `body.amount ?? body.amountNgn`, so this route's `amountUsd`
  leaves its **spend ceilings** unresolved while its tier and account-status gate still runs.
  That is correct and load-bearing: a withdrawal credits the customer, and a daily
  transaction limit is a promise about how much they may send *out*. Counting an inbound
  movement against it would shrink the customer's own send allowance because they moved
  their own money between their own pockets.
- `enforceFraudControls` **does** get the amount, converted to naira, because the velocity of
  a card being drained is exactly what it exists to see.

`requirePinForDebit` is **not** applied. There is no `card_withdraw` scope in
`TXN_BIOMETRIC_SCOPES`/`WEBAUTHN_SCOPES`, and adding one without the matching client changes
would silently downgrade every customer to typing a PIN. The value lands in the customer's
own wallet and sending it anywhere else is already PIN-gated, so this is defence in depth
rather than the primary control — worth doing as its own coordinated change.

---

## 7. Schema changes

`migrate_swerv.ts`, run at boot (non-fatal), all statements idempotent.

### `virtual_cards.provider` — the important one

A card did not record who issued it; the issuer was re-derived from `currency` on every
call. That is correct only while a currency has one issuer for all time, and USD issuance
is moving from Allawee to Swerv.

Under the old scheme, flipping `PROVIDER_CARD_ISSUING_USD` would **retroactively
re-address every USD card ever issued**. Freezing a legacy Allawee card would send its
Allawee card id to Swerv, take a 404, and record a FAILED freeze on a card still perfectly
spendable at Allawee. A customer pressing "freeze" on a card they believe is compromised
and being told it worked is exactly the outcome `cards/status.ts` exists to prevent.

`getCardProvider(currency, issuedBy)` now prefers the recorded issuer, falling back to
currency routing for legacy rows and for an unrecognised value (loudly — a typo in one
column must not make a card permanently unmanageable). Threaded through
`cards/lifecycle.ts` (both `transition` and `reconcileCard`) and the `/reveal` route.

Backfill sets `'allawee'` for every non-fabricated card, since that is where they all went.
`MOCK-`/`PENDING-` cards are left NULL — they exist at no issuer, which is what
`lifecycle.isProviderBackedCard` already assumes.

### `provider_customers`

Issuer identity lived in `users.allawee_customer_id` / `allawee_status`, read from about
ten places including the Allawee webhook's owner lookup. With two issuers that is wrong: a
Swerv customer id written there would be found by the Allawee handler and treated as an
Allawee customer, and a user with an identity at both issuers has nowhere to put the second.

`provider_customers` is keyed `UNIQUE (user_id, provider)` — which is also the concurrency
control, since `saveProviderCustomer` upserts through `ON CONFLICT`. The legacy columns are
still dual-written for Allawee, so no existing reader changes. `users.id` remains the only
identifier PulsePay reasons about internally.

This also fixed a latent bug: the create-card route's precondition was
`!user.allaweeCustomerId`, so a user who already held an Allawee card would be **skipped**
and their first Swerv card would fail with "no customer id at this provider" and nothing
explaining why. `cardIssuer.ensureCardCustomer()` asks the question per (user, issuer).

### `provider_customers` KYC readiness columns

`synced_kyc_tier` (what we have delivered), `card_eligible` (the issuer's verdict) and
`last_synced_at`. The first two are kept apart on purpose — see
[Eligibility](#eligibility). `card_eligible` is nullable because "not yet reported" must
stay distinct from "the issuer said no", and the upsert `COALESCE`s it so an unknown never
overwrites a known verdict. `synced_kyc_tier` uses `GREATEST` so a late Tier 1 re-sync
cannot erase a Tier 2 record.

### `card_kyc_sync`

The KYC outbox. `UNIQUE (user_id, provider, tier)` is the idempotency guarantee, not an
optimisation. Stores no KYC data — see [The outbox](#the-outbox).

### `card_webhook_events` audit columns

Added `provider`, `raw_payload` (jsonb), `signature_verified`, `process_status`,
`process_error`, `processed_at` to the table that already carried the `UNIQUE(event_key)`
mutex — so one table gives both idempotency and an auditable record.

### `card_failures`

Every declined or failed card transaction, classified. `UNIQUE (provider,
provider_event_key)` is what stops a redelivered webhook charging the fee twice, and
`outstanding_fee_ngn` / `recovered_at` are the arrears a wallet credit settles.

### `card_withdrawals`

The in-flight state a withdrawal occupies between "instructed" and "confirmed" — the state
that had nowhere to live, which is why the wallet used to be credited immediately and hoped
for the best. Carries the FX quote locked at authorisation, so confirmation pays what the
customer was shown. Two partial unique indexes:
`(card_id) WHERE status = 'PENDING'` (one in flight per card) and
`(provider, provider_ref) WHERE provider_ref IS NOT NULL` (one reference settles one
withdrawal).

---

## 8. Configuration

| Variable | Default | Purpose |
|---|---|---|
| `SWERV_BUSINESS_ID` | — | Business id; also derives the AES key/IV |
| `SWERV_SECRET_KEY` | — | Secret key for Basic auth |
| `SWERV_BASE_URL` | `https://sandbox.swervpay.co/api/v1` | **Sandbox by default** |
| `SWERV_WEBHOOK_SECRET` | — | Compared to `X-SWERV-SECRET`; absent ⇒ webhooks rejected |
| `SWERV_WEBHOOK_SIGNING_KEY` | — | HMAC key for `card.contactless.activation` |
| `SWERV_USD_CARD_ISSUER` | `VISA` | `VISA` or `MASTERCARD` |
| `SWERV_USD_CARD_TYPE` | `DEFAULT` | `DEFAULT`, `LITE` or `COOPERATE` |
| `SWERV_AMOUNT_UNIT` | `major` | See below |
| `SWERV_ALLOW_MONEY_MOVEMENT` | `true` | Kill switch for fund/withdraw. Only an explicit `false` disables. See §9 |
| `SWERV_REQUEST_TIMEOUT_MS` | `PAYMENT_REQUEST_TIMEOUT_MS` or 30000 | Per-request abort |
| `PROVIDER_CARD_ISSUING_USD` | `allawee` | Set to `swerv` to route USD cards to Swerv |

Credentials are read only through `paymentConfig` and never leave the server. The startup
log reports configuration state, the active card product and the amount-unit assumption
without printing any secret.

### `SWERV_AMOUNT_UNIT`

Swerv's documentation says both things:

- Create Card: *"amount is expressed in the currency's major unit. For example, 1000 means
  NGN 1,000, not 1,000 kobo."*
- Card overview, Fund/Withdraw: *"The amount to fund in the smallest currency unit."*
- Wallet samples annotate balances as *"in the smallest currency unit"*.

Those cannot both be true without a per-endpoint rule, and the spec types every one of
these fields as a bare number with no unit declared. For USD the difference is 100×.

The contradiction is quarantined in `amounts.ts` — every conversion goes through
`toWireAmount`/`fromWireAmount`, so confirming the rule is a one-line change with tests
attached. The default follows the only explicit, unambiguous statement in the docs (the
Create Card page states it as a correction, which reads as deliberate). Only the exact
string `minor` switches modes, so a typo cannot silently enable a hundred-fold conversion.

---

## 9. Not implemented, and why

### Money movement — now implemented, still switchable

`fundVirtualCard` and `withdrawFromVirtualCard` are live. The gate
(`SWERV_ALLOW_MONEY_MOVEMENT`) remains but now **defaults on**, and only an explicit
`false` disables it.

It existed because PulsePay's ledger, FX and fee rules for a Swerv card were undefined, and
moving customer money under unapproved assumptions was the wrong risk. Those rules arrived
on 2026-08-31 and are implemented (§6), so refusing to fund a card is no longer the safe
option — it is just a broken card. The flag stays as a kill switch: an FX misconfiguration
or a mid-migration issuer change are both situations where an operator wants funding stopped
in seconds rather than in a deploy.

The flag cannot change a rate or a fee. Those live entirely in `cards/fx.ts` and read the
admin panel; the flag only controls whether the issuer is called at all.

**Still true, and important for whoever reviews the withdrawal path:** Swerv's withdraw
moves funds from the card to the **business** account, not to a customer wallet. PulsePay
credits the customer separately, and question 5 in §11 — whether a 200 from `/withdraw`
means settled, or whether the confirming `card.transaction` webhook is the settlement —
is still open. Until Swerv answers, the wallet credit follows the successful call, and the
instruction that a withdrawal should stay PENDING until settlement is confirmed is **not
yet implemented**. That is the one place this integration knowingly differs from the brief,
and it is blocked on the provider rather than on us.

### Provider fees are not recharged

`card.charges` events — Swerv's decline and cross-border fees — are recorded as `FEE` rows
against the card for visibility and reconciliation, and are deliberately **not** passed on
to the cardholder. Whether Swerv's cost is absorbed or recharged is a pricing decision, and
the pricing rules in §6 do not cover it.

### Refused outright

| Operation | Why |
|---|---|
| `listVirtualCards` | `GET /cards` is business-wide and the card object carries no customer id, so Swerv cannot answer "which cards belong to this user". `virtual_cards` is the authority. Returning `[]` would be a false statement that the user owns no cards. |
| Merchant tokens | Swerv documents no tokenised-merchant API |
| `terminateCustomerCards` | No bulk endpoint. `POST /customers/{id}/blacklist` exists but is a different action with different consequences; substituting it would be a lie about what happened |
| All banking | Swerv offers payouts, wallets, collections, bills, bank resolution and BVN lookup. 9PSB owns every one of those here. Two sources of banking truth is a ledger problem; two sources of identity truth is a compliance problem |

---

## 10. Test plan

### Automated — 401 tests, `pnpm --filter @workspace/api-server test`

| Requirement | Where |
|---|---|
| Auth: Basic → Bearer, caching, single-flight refresh, **confirmed 1h TTL** | `SwervClient.test.ts` |
| 401-retry-once, no infinite loop, API errors by status, timeouts, invalid requests | `SwervClient.test.ts` |
| Credentials never in errors | `SwervClient.test.ts` |
| Card creation, **Visa and Mastercard**, LITE, async/pending path | `SwervAdapter.test.ts` |
| Card retrieval, freeze/unfreeze/terminate (`POST`) | `SwervAdapter.test.ts` |
| Transactions: approved, declined, failed, **reversed** | `SwervAdapter.test.ts`, `status.test.ts` |
| Sensitive data; AES round-trip against Swerv's own scheme | `cardDetails.test.ts` |
| Signature/secret verification, fail-closed, replay window | `webhookEvents.test.ts` |
| Duplicate webhooks, concurrent duplicates, APPROVED-then-REVERSE | `swervWebhook.test.ts` |
| Contactless code never persisted | `swervWebhook.test.ts` |
| Issuer pinning across a routing flip, incl. funding and withdrawal | `currency-provider-routing.test.ts` |
| **KYC sync**: SIMULATED refused, unverified refused, tier gating, per-tier field inclusion | `kycSync.test.ts` |
| **KYC sync**: idempotency (incl. concurrent), never-throws, retry/backoff, abandon, skip-vs-retry | `kycSync.test.ts` |
| **KYC sync**: PII never logged | `kycSync.test.ts` |
| **Eligibility**: tier gate, issuer-missing, pending vs rejected, NGN not gated, no issuer wording leaked | `kycSync.test.ts` |
| **Pricing**: $3 issuance, $1.50 maintenance, no markup on our own fee | `fees.test.ts` |
| **FX both directions**, fee shown separately, never negative, reversal stays fee-free | `fx.test.ts`, `withdrawal.test.ts` |

### Sandbox — what it can prove

Set the credentials, leave `SWERV_BASE_URL` at its sandbox default, set
`PROVIDER_CARD_ISSUING_USD=swerv`, create a webhook in Swerv's dashboard pointing at
`https://<host>/api/webhooks/swerv`, and use their **Send test** button first.

1. Verify a customer to Tier 1 and confirm a Swerv customer appears within ~5 minutes
   (`GET /api/cards/eligibility` → `ISSUER_KYC_PENDING`).
2. Verify to Tier 2 and confirm the KYC submission is accepted; watch `card_kyc_sync` go to
   `synced` for both tiers.
3. Confirm `GET /api/cards/eligibility` becomes `ELIGIBLE` once Swerv reports the customer
   ready.
4. `POST /cards` USD — VISA/DEFAULT and MASTERCARD/LITE. Note how long `card.created` takes.
5. `GET /cards/{id}` — **confirm `encrypted_details` decrypts with the documented key/IV**,
   and whether `card_number`/`cvv` are also populated.
6. Freeze → `GET` → confirm `freeze: true` with `status` unchanged, which is the assumption
   the status mapper is built on. Then unfreeze, then terminate.
7. Fund a card and confirm the FX applied matches the admin-configured rate exactly.
8. Replay a webhook from the dashboard and confirm the second delivery is recorded as a
   duplicate with no second effect.

### Live test account — what sandbox cannot prove

Swerv confirmed (2026-08-31) that **card-transaction testing needs a test account on their
live environment**; sandbox has simulate-credit endpoints for wallets, collections and
checkouts but nothing for cards.

So the following must be exercised on the live environment with a funded test account and a
small real balance, with `SWERV_BASE_URL` pointed at production:

- a successful card transaction, and the `card.transaction` webhook it produces;
- a **declined** transaction, and confirmation that `DECLINED` is distinguishable from
  `FAILED` in what Swerv sends;
- a **reversal**, and confirmation that the `APPROVED` → `REVERSE` pair does not collide in
  our dedupe key (the automated test proves the key; this proves the real payloads);
- a `card.charges` event, to see a real `charge_type`;
- the real shape of `GET /cards/{id}/transactions`, especially whether `id` is a
  transaction id (question 2 below).

Before doing this, note that `SWERV_BASE_URL` pointing at production also makes card
issuance live. Use a dedicated test PulsePay account, and expect the startup log's
`🚨 PRODUCTION` warning.

---

## 11. Still open with Swerv

Seven of the original ten are resolved (see the table at the top, plus amount units below).
These remain, each handled
by a conservative assumption named so the fix is a single change. **None has been silently
guessed.**

1. ~~**Amount units.**~~ **RESOLVED** — Swerv confirmed amounts are in the **smallest
   currency unit**. `toWireAmount`/`fromWireAmount` convert by default; `SWERV_AMOUNT_UNIT=major`
   remains only as a no-deploy escape hatch, because a wrong answer here is a 100× error.

2. **`card.transaction` identifiers.** The documented sample shows `id` and `card_id` with
   the same value (`card_123456789`), which looks like a copy-paste error. Which field
   carries the transaction's own id, and is `reference` unique per transaction or shared
   between an authorisation and its reversal? *(We treat `reference` as the transaction key
   and include `status` in the dedupe identity, so a shared reference is safe either way.)*

3. **Webhook event identity.** Confirmation 2 says the webhook requirements are confirmed,
   but not the specific answer we asked for: standard events carry no `id` and no
   `X-SWERV-Event-Id`, and the shared-secret header is constant. Is there a per-delivery
   identifier we should deduplicate on? Is a redelivery guaranteed byte-identical?
   *(We synthesise a key from event type plus identifying fields including status.)*

4. **Webhook signing for standard events.** Is HMAC signing — as used for
   `card.contactless.activation` — available for all card events? A static shared secret is
   replayable by construction, and we would prefer signatures on the money-relevant events.

5. **Settlement semantics for withdrawal.** ⚠️ **Still open, and the withdrawal flow now
   depends on the answer.** When `POST /cards/{id}/withdraw` returns 200, have funds settled
   to the business account, or is a subsequent `card.transaction` with `category: WITHDRAW`
   the settlement confirmation?

   *Assumption taken:* the response only ACCEPTS the instruction, and the `card.transaction`
   event is the settlement. `SwervAdapter.withdrawalSettlement = "CONFIRMED_BY_WEBHOOK"`, so
   the customer's wallet is credited by that webhook and not by the call returning. This is
   the safe reading — `{ message }` cannot carry the stronger meaning — but it is an
   assumption, not a confirmation.

   *Two things to confirm with Swerv:*
   - Does a settling `card.transaction` with `category: WITHDRAW` **always** follow a
     successful withdraw call? If it does not, every Swerv withdrawal will sit pending for
     an hour and then escalate to `NEEDS_REVIEW`. The sweeper makes that visible rather than
     silent, but it would be visible on every withdrawal.
   - Does the withdraw response, or that event, carry a reference we can correlate on?
     Because it does not today, PulsePay correlates on **card + amount** and therefore
     allows only **one in-flight withdrawal per card** (a partial unique index). A reference
     in the response would let that restriction be lifted.

6. **A withdrawal reversal after the customer has spent the proceeds.** Not a Swerv
   question — a PulsePay policy one, surfaced by building this. If Swerv reverses a
   *confirmed* withdrawal and the customer has already spent the naira, the card is made
   whole and the naira clawback is recorded as a shortfall and escalated. There is
   deliberately **no automatic recovery from a future credit**, because taking money from a
   later top-up to cover a provider's reversal is a decision about customer funds that
   should be made explicitly, not inferred. Needs a product answer.

7. **Card status vocabulary.** The spec does not enumerate
   `TypesBusinessVirtualCard.status`; only `"ACTIVE"` appears in samples. What is the full
   set, particularly during issuance and after termination? *(Unknown values map to
   `pending`, and the `freeze` boolean takes precedence for frozen-ness.)*

8. **USD Mastercard product type.** Swerv confirmed Mastercard is supported for USD; the
   Create Card page still says Mastercard USD is `LITE` only. Is USD + MASTERCARD +
   `DEFAULT` now valid? *(Only LITE is sent for Mastercard; `DEFAULT` on Mastercard is
   refused with a message pointing here.)*

9. **Customer KYC tiers.** `POST /customers/{id}/kyc` takes a `tier` string that the spec
   does not enumerate. We send `"1"` for PulsePay Tier 1 and `"2"` for Tier 2 and Tier 3.
   Is Swerv's full-KYC tier `"2"`, and is there a tier above it? *(PulsePay Tier 3 submits
   as Swerv tier 2 with the address filled in, rather than inventing a tier 3.)*

---

## 12. Rollout

1. Deploy. Nothing changes: `PROVIDER_CARD_ISSUING_USD` still defaults to `allawee`, the
   migration is additive, and Swerv is inert without credentials. The only behaviour that
   changes for existing customers is the **$1.50 maintenance fee** (from $0.50) and the
   **FX conversion fee now applied on withdrawal** — both are pricing changes and should be
   announced rather than shipped quietly.
2. Confirm the migration ran: `provider_customers` (with the three KYC columns),
   `card_kyc_sync`, and `virtual_cards.provider` backfilled to `allawee` for existing
   non-mock cards.
3. Set the Swerv sandbox credentials and the webhook secret. Check the startup log and
   `checkProviderHealth` (a real authenticated `GET /business`, so a pass proves the whole
   chain).
4. Set `PROVIDER_CARD_ISSUING_USD=swerv`. Existing Allawee cards keep working because they
   record their issuer in `virtual_cards.provider`, and every operation on an existing card
   — freeze, unfreeze, terminate, status read, reveal, funding, withdrawal, merchant tokens,
   transaction reads — resolves the issuer from that column rather than from the currency.
   Cards issued before the column existed fall back to currency routing, the old behaviour.
5. Backfill KYC for already-verified customers: `enqueueAllApprovedTiers` is idempotent, so
   a one-off script over Tier 2+ users is safe. Watch `card_kyc_sync` for `abandoned` and
   `skipped` rows — the latter will include anyone whose identity is `SIMULATED`.
6. Work through the sandbox list in §10.
7. Open a Swerv live test account and work through the live-only list in §10.
8. Resolve questions 2 and 7 before production traffic. **Question 5 is the one to raise
   first**: USD withdrawals now wait for a `card.transaction` confirmation before crediting
   anybody, so if that event does not reliably arrive, every withdrawal will sit pending for
   an hour and then escalate. Watch `card_withdrawals` for `NEEDS_REVIEW` during the live
   test — an empty set there is the evidence the assumption holds.
9. Point `SWERV_BASE_URL` at production once Swerv's own go-live checklist is complete.

### Monitoring

- `card_kyc_sync` where `status IN ('abandoned', 'failed')` — customers who cannot get a
  card, with the reason.
- `provider_customers` where `card_eligible IS NULL` and `synced_kyc_tier >= 2` — submitted
  and awaiting Swerv's verdict.
- `card_webhook_events` where `process_status = 'failed'` — events that need deliberate
  replay.
- The `card-kyc-sync` cron line in the logs reports counts per pass.

# Swerv (Swervpay) USD virtual cards

Status: **implemented against Swerv's published contract plus their direct confirmations,
sandbox-ready, not routed by default.** Card infrastructure, proactive KYC
synchronisation, customer-facing pricing and FX, the decline/fee taxonomy and the
authorise-then-confirm withdrawal flow are all in place. See
[Still open](#11-still-open-with-swerv) for the conflicts that remain deliberately
unresolved. **Swerv's second round of answers closed the withdrawal-settlement question and
corrected a real bug in how a settlement was matched** — see
[The net-settlement trap](#the-net-settlement-trap). **Their third round closed three more
and corrected a second real bug**: the withdraw response *does* carry a transaction id, and
`card.charges` carries *no* link to the declined transaction — see
[third round](#confirmed-directly-by-swerv-third-round).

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

## Confirmed directly by Swerv, second round

These closed four of the remaining open questions and corrected one of our assumptions.

| # | Confirmation | Where it lands |
|---|---|---|
| 7 | **A 200 from Withdraw means accepted and processing, NOT settled.** Settlement is the `card.transaction` webhook with `category: WITHDRAW`, `status: COMPLETED`, `type: DEBIT` — sent after the funds reach the Swerv business USD balance | §6a. Our assumption was right; all three conditions are now asserted individually, because each is the difference between paying a customer and not |
| 8 | **`transaction_id` is the unique transaction identifier**; `card_id` identifies the card. Idempotency key: **`event + transaction_id + status`**. `reference` retained for reconciliation | `deriveSwervEventKey` implements exactly that triple. This closed the `id`/`card_id` sample confusion — it *was* a documentation error |
| 9 | **Standard card webhooks are shared-secret only** (`X-SWERV-SECRET` over HTTPS), compared securely against the key issued at webhook creation. No HMAC for standard events | `constantTimeEquals` already hashes both sides to 32 bytes before `timingSafeEqual`. Replay resistance therefore rests entirely on the idempotency key, which is why #8 matters as much as it does |
| 10 | **Each card has an independent balance** — a $0 card declines even with a funded business wallet. A billable decline is charged to the card, or to the **business wallet** if the card cannot cover it while keeping its minimum. At a $0.50 configured fee, the wallet debit is $0.50 | Confirms the two-evidence billability model: `charges` on the transaction covers the card route, a `card.charges` event with `funding_source: BUSINESS_WALLET` covers the other. Both were already treated as evidence |
| 11 | **Withdrawn funds reach the business balance NET of any configured withdrawal fee** | ⚠️ **This corrected a real bug** — see [The net-settlement trap](#the-net-settlement-trap) |

## Confirmed directly by Swerv, third round

These closed three more open questions and **corrected a second real bug**. Two of them
changed decisions this integration had been built around, so the reasoning is recorded rather
than just the outcome.

| # | Confirmation | Where it lands |
|---|---|---|
| 12 | **Webhook auth is the static `X-SWERV-SECRET` header over HTTPS.** Validate it before processing any event. HMAC signing is "being considered as a security enhancement, but there is no committed release date yet" | Already how it worked — `verifySharedSecret` + `constantTimeEquals`, failing closed when the secret is unset. Now recorded as confirmed rather than inferred, because requiring HMAC today would reject every genuine delivery. §11 item 4 |
| 13 | **The Withdraw response DOES include `transaction.id` and `transaction.reference`.** Correlate the settling `card.transaction` webhook by matching its `transaction_id` to `transaction.id`; the `reference` is a secondary reconciliation identifier | ⚠️ **This corrected a real bug.** The adapter documented that response as `{ message }` and nothing more, and threw it away. See [Correlating a withdrawal by its transaction id](#correlating-a-withdrawal-by-its-transaction-id). §11 item 5 |
| 14 | **`card.charges` carries NO identifier for the declined transaction.** `card.charges.reference` identifies the separate fee transaction debited from the business wallet. Card id, merchant details and timestamps "can assist with reconciliation, but should not be treated as a definitive causal match". Swerv "intend to expose the originating transaction ID/reference" | ⚠️ **This invalidated a design.** The promotion lookup matched a failure on either of its identifiers against that reference — which could charge a customer for someone else's decline. See [An unattributable decline fee](#an-unattributable-decline-fee). §11 item 2 |
| 15 | **There is no PIN-management API for USD Visa or Mastercard virtual cards.** `PATCH /cards/{id}/pin` is NGN Verve only. USD cards "are intended for online/card-not-present transactions and are not expected to require a card PIN"; if a merchant prompts for one, "that payment flow may not be supported". The contactless activation OTP is **not** the card PIN | Confirms `cardPinCurrencies = ["NGN"]` as settled fact. The gap this exposed was in the UI, not the adapter — see [§6b](#6b-card-pin). §11 item 10 |

### Correlating a withdrawal by its transaction id

The withdrawal flow was built on a documented belief that turned out to be false. `SwervAdapter`
carried this comment on `withdrawFromVirtualCard`:

> `POST /cards/{id}/withdraw` responds with `{ message }` and nothing else — no reference, no
> status, no amount.

So the call was typed as `SwervSuccessResponse` and its body discarded — even though
`SwervTransactionEnvelope`, describing `{ message, transaction }` for exactly this endpoint,
already existed in `types.ts` and was simply never used.

Everything downstream was shaped by that absence. A settling webhook could only be matched to a
withdrawal **by card and amount**, which is ambiguous the moment two are in flight on one card,
which is why a partial unique index forbids that state.

Now:

- `withdrawFromVirtualCard` returns a `CardWithdrawalReceipt` — the refreshed card plus
  `providerTransactionId` and `providerReference`. Read defensively: `SwervClient` returns
  `undefined` for an empty 200, and an issuer that returns no id is a supported outcome.
- `card_withdrawals` gained `provider_transaction_id`, written at authorisation, with a partial
  unique index so one issuer transaction cannot belong to two withdrawals.
- `matchPendingWithdrawal` matches on that id first. **A mismatch is refused, not fallen back
  from**: if the event names one transaction and the card's pending withdrawal was authorised
  under another, confirming would pay one withdrawal's quote against the other's settlement.
- The card-and-amount fallback stays, because `provider_transaction_id` is null in three real
  cases: the window between inserting the hold and the issuer replying (the row must exist
  before we instruct anybody), issuers that return no id, and rows authorised before the column
  existed.

One detail worth stating because it is the same mistake as item 14 in miniature: the webhook
passes `data.transaction_id` **strictly**, not the existing `providerTxnId` variable that falls
back to `reference` and then `id`. That variable is the *dedupe* key, where any stable value
will do. A *correlation* key must be exact, or it will confidently match the wrong thing.

### An unattributable decline fee

This is the correction that mattered most, because the old behaviour could take money from the
wrong customer.

PulsePay charges a failed-transaction fee only on positive evidence that Swerv charged us. One
source of that evidence is `charges` on the declined transaction itself, which is per-transaction
and sound. The other was a `card.charges` event with `charge_type: CARD_DECLINE_FEE`, and the code
promoted a recorded failure to billable by matching:

```ts
const reference = data.transaction_id || data.reference || data.id;
// ...matched against EITHER provider_event_key OR provider_reference on card_failures
```

Swerv have now confirmed none of those three names the declined transaction. So that lookup was
wrong in the dangerous direction: either it never matched — making it decoration — or it
coincidentally matched an unrelated failure and charged a customer for a decline that was not
theirs.

The fix splits the two consequences of promotion, because they deserve opposite treatment:

- **The fee is money**, so it now requires a field whose *name* asserts the link
  (`source_transaction_id` and siblings, declared ready for Swerv's promised improvement). Until
  that arrives the branch does not fire, the fee is absorbed by PulsePay, and the volume of
  unattributable fees is logged so the absorbed cost is measurable.
- **The freeze is protective**, so it no longer waits for evidence that cannot arrive.
  `countsTowardsProtection` previously required `billability === "BILLABLE"`, which was only
  reachable via this now-impossible promotion — meaning the repeated-failure freeze **silently
  never fired** for the ordinary case. It now counts `UNKNOWN` too, and still refuses
  `NOT_BILLABLE` so a misconfigured category list cannot freeze a card over PulsePay's own
  timeouts.

A control that cannot trigger is worse than no control, because the system reports having one.
The asymmetry is deliberate and is asserted by a test so it does not get "tidied" back into a
single rule: `UNKNOWN` is enough to protect a card and deliberately not enough to bill a person.

Everything below was written against
[Swerv's OpenAPI document](https://docs.swervpay.co/api-reference/openapi.json) and
[their card](https://docs.swervpay.co/card/introduction) and
[webhook](https://docs.swervpay.co/webhooks/card) references, not against assumed shapes.
That is the whole point: `docs/card-issuer-integration-gap.md` records what happened last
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
| `cards/obligations.ts` | Recoverable debts, instalment recovery, and the recovery restriction |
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

| Currency | Issuer | Types | In PulsePay's scope? |
|---|---|---|---|
| USD | VISA | DEFAULT, LITE, COOPERATE | ✅ Yes |
| USD | MASTERCARD | LITE only | ✅ Yes |
| NGN | VERVE | DEFAULT | ❌ **No — refused, see below** |

#### USD only: PulsePay has not contracted Swerv's naira card

**PulsePay's Swerv integration covers the USD card programme and nothing else.** NGN/VERVE is
a real Swerv product and stays in the table above because that is a fact about *their* API —
but `createVirtualCard` **refuses any non-USD currency** before it touches the provider.

The two facts are modelled separately in the adapter: `SUPPORTED_COMBINATIONS` is what Swerv
offers, `CONTRACTED_CURRENCIES` is what we sell. Anyone who deletes the NGN row to "tidy up"
removes the record that this is a scope decision and starts implying Swerv cannot issue naira
cards, which is not true.

**Why a hard refusal and not simply "we won't point NGN at Swerv":** `PROVIDER_CARD_ISSUING_NGN`
accepts any known provider name, `swerv` is one, and its credentials are configured the moment
the USD programme goes live. So a single mistyped or copy-pasted env var was the entire distance
between "naira cards go to their own issuer" and "we just issued a Verve card with no agreement
behind it, and charged a customer for it". An error is recoverable; a live card on an
uncontracted product has to be terminated and refunded, and Swerv's NGN issuance fee is charged
to us either way.

The refusal message says explicitly that Swerv's API *does* offer NGN and names
`PROVIDER_CARD_ISSUING_NGN`, so an operator is not left concluding the provider is incapable
when the real problem is one variable pointing at the wrong place.

Re-enabling, if the naira programme is ever contracted: add `"NGN"` to `CONTRACTED_CURRENCIES`
and drop the NGN short-circuit in `resolveCardProduct`. Note that Swerv charges **₦1,000 to
issue a Verve card, on top of the initial balance**, plus **₦500 per declined transaction** —
neither of which the USD pricing path accounts for.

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
collide with another issuer's keys already in the table, and carry no payload content.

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
alone would let a Swerv-authenticated delivery act on another issuer's row that happened to share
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
| USD monthly maintenance | **$2.00** per active card | `card_settings.card_maintenance_fee_usd` (was $1.50, and $0.50 before that) |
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

For an issuer that settles synchronously (the issuer) both steps run inside the one request and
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

### The authoritative confirmation

Swerv confirmed the exact triple:

```
category: WITHDRAW   +   status: COMPLETED   +   type: DEBIT
```

All three are checked, individually, because each is the difference between paying a
customer and not. `type` is checked against Swerv's **raw** value rather than PulsePay's
mapped one — `mapSwervTransactionType` returns `DEBIT` for anything in the `WITHDRAW`
category, so asserting the mapped value would be asserting nothing.

A `WITHDRAW` event that is still `PENDING`, or that reports `CREDIT`, changes nothing.

### The net-settlement trap

Swerv confirmed that withdrawn funds reach the business balance **net of any configured
withdrawal fee**. So the settling event's amount can legitimately be *smaller* than the
amount that left the card.

The first implementation matched a settlement to a pending withdrawal on card **+ exact
amount**. That would have refused every real settlement the moment Swerv configured a
withdrawal fee — every withdrawal timing out into `NEEDS_REVIEW`, looking exactly like a
Swerv outage rather than an arithmetic assumption of ours. It is the kind of bug that is
invisible in sandbox and total in production.

The fix separates identity from corroboration:

- **Identity** is the event's `category` plus the card, which the one-pending-per-card index
  makes unambiguous. An ordinary purchase is also a `DEBIT` of an arbitrary amount, so
  `category` is what distinguishes a settlement from spend.
- **Amount** is corroboration, read directionally:
  - reported **≤** expected → confirmed. The shortfall is Swerv's withdrawal fee and is
    stored in `provider_settled_amount` so the spread is reconcilable.
  - reported **>** expected → **not** confirmed. More cannot come back than went out, so
    this event is not what we think it is; it escalates rather than paying out.

The customer is paid the quote locked against what left **their** card, either way. Swerv's
withdrawal fee is our cost of doing business, exactly like their $0.50 decline fee — and
the same reasoning applies in the other direction: we charge the customer $1.00 for a
billable decline and pay Swerv $0.50.

### A reversal after the money has been spent

A reversal can land days after the credit, by which time the naira may be gone. The three
easy answers are all wrong: forcing the wallet negative invents an overdraft nobody
designed, absorbing the loss creates money, and not recording the reversal leaves our ledger
disagreeing with Swerv's. So the debt becomes a row.

```
reversal confirmed
  → card balance restored, REVERSAL row written to the card ledger
  → an explicit obligation is raised for the naira that was credited
  → recovery: USD balance first, then NGN at the ORIGINAL locked rate
  → recovered in full, or partially with the remainder left outstanding
  → outbound money movement is restricted until it is settled
```

**Recovery source: the NGN wallet, and only the NGN wallet.** A settled decision, not a
limitation. PulsePay keeps USD on the card inside the Cards section and does **not** have a
per-user USD wallet; the NGN wallet plus this ledger are the source of truth for
PulsePay-side money movement. That makes naira the correct source for two reasons: the
withdrawal credited the NGN wallet after conversion, so the naira **is** the debt; and a card
balance is the *provider's* figure rather than a fund PulsePay can spend — debiting it would
desynchronise our balance from Swerv's, and resynchronising would mean withdrawing from the
card again, which is the operation that just reversed.

**The rate.** Recovery uses the rate stored on the withdrawal, not the current admin rate.
Both are "PulsePay's approved rate" — the stored one is a snapshot of exactly that config —
but only the stored one returns the customer to where they were. Clawing back at a moved rate
would turn a provider's mistake into an FX trade against a customer who did nothing wrong,
which is the same rule `cards/reversal.ts` already applies to admin reversals.

**Partial recovery is normal.** Whatever is available is taken, oldest debt first, and the
remainder stays outstanding and visible. Nothing is ever manufactured and the wallet is never
driven negative. Every instalment writes both a wallet ledger row naming the obligation and a
`card_obligation_recoveries` line — because one debt recovered over three top-ups needs three
explanations, not a running total that overwrites the last one.

**The restriction.** While a debt is outstanding, outbound money movement is refused:
transfers (internal and bank), card funding, card withdrawal, vault deposits and bill
payments. The customer can still log in, read their history, complete KYC, receive money, add
funds and see exactly what is owed (`GET /api/cards/recovery`). It is enforced twice, on
purpose — `enforceRecoveryRestriction` on each route for a clear 403 naming the amount, and a
binding check inside `storage.debitWallet` so a route added later without the middleware is
still covered.

The restriction is **derived from the debt, never stored as a flag on the user.** A stored
flag is a second source of truth that drifts: left set after settlement it locks someone out
of their own money over nothing, cleared early it protects nothing. Deriving it means the
restriction lifts the instant the last naira is recovered, with no cleanup step that can fail.

PulsePay's own charges and the recovery debits themselves are exempt — otherwise the
restriction would block the only thing that lifts it.

> ⚠️ **One conflict remains.** Swerv has no PIN for USD cards — see
> [Card PIN](#6b-card-pin).
>
> The USD-wallet question is **resolved**: PulsePay will not introduce one. The earlier
> USD-then-NGN ordering and its `usdRecoverySource` stub have been removed rather than left
> as a comment promising a path that is not coming.

### One in-flight withdrawal per card

`card_withdrawals_one_pending_per_card_idx`, a partial unique index. Load-bearing, not
hygiene: **the withdraw call's response carries no identifier** — `transaction_id` exists on
the settling *webhook*, but there is nothing to correlate on at authorisation time. So the
confirming event can only be matched back by card + category, which is ambiguous the moment
two withdrawals are in flight on one card. The index makes that state unreachable instead of
resolving it by guesswork, and it is also what makes "no conflicting pending withdrawal" a
database guarantee rather than a check that races.

**This is the one restriction still worth trying to lift with Swerv**: a `transaction_id` in
the withdraw response would let two withdrawals run concurrently on a card.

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

## 6b. Card PIN

**Two different PINs, and they must not be confused.**

| | Card PIN | Transfer PIN |
|---|---|---|
| Four digits for | using the card where a PIN is required | authorising money movement in PulsePay |
| Held by | the issuer, and PulsePay for its own checks | PulsePay only |
| Authorises | card usage | wallet → bank, wallet → wallet, card → wallet, bill payments |
| Stored as | bcrypt in `virtual_cards.card_pin_hash` | bcrypt in `users.transfer_pin_hash` |

The card PIN is **never** accepted as authorisation for a PulsePay money movement, and the
existing route already refuses a card PIN that equals the transfer PIN
(`CARD_PIN_SAME_AS_TRANSACTION_PIN`) — because a customer who set them the same would have
turned a PIN they type at merchants into their wallet credential.

`POST /api/cards/:cardId/pin/set` is authorised by the **transfer PIN**, which is the right
way round: proving you are the account holder is a PulsePay operation, and setting a card PIN
is a consequence of it.

**Ordering: issuer first, then our own store.** If the issuer holds the PIN it is what a
terminal validates, so storing locally after the issuer refused would tell the customer their
PIN was set and let them find out otherwise at an ATM. The response carries `issuerPin`:

- `"SET"` — the issuer accepted it; a terminal will validate it.
- `"NOT_SUPPORTED"` — this issuer has no PIN for this product. PulsePay's own card PIN still
  governs PulsePay's own checks, but no terminal will validate it.
- `502 CARD_PIN_ISSUER_REFUSED` — nothing was stored, and the existing PIN is unchanged.

Capability is **declared** by the adapter (`cardPinCurrencies`) rather than discovered by
attempting the call, because a failed attempt cannot tell "this product has no PIN" apart from
"the issuer was briefly unreachable" — and those must produce different answers for the
customer.

> ✅ **`SwervAdapter.cardPinCurrencies = ["NGN"]` is settled fact, not a cautious default.**
> Swerv confirmed on 2026-08-31 that there is **no PIN-management API for USD Visa or
> Mastercard virtual cards**; `PATCH /cards/{id}/pin` is NGN Verve only. Their framing answers
> the follow-up too: those cards "are intended for online/card-not-present transactions and are
> not expected to require a card PIN", and if a merchant prompts for one, "that payment flow may
> not be supported". Widening this array would need an API that does not exist. See §11 item 10.

> ⚠️ **The contactless activation OTP is not the card PIN.** Swerv volunteered this. They are
> separate values with separate purposes, and treating the activation code as a PIN would be
> both wrong and a disclosure risk — which is why `handleContactlessActivation` never persists
> it.

### Telling the customer before they choose, not after

The `issuerPin` field above made the *success* message honest. It did not make the *flow*
honest, and that was the real defect Swerv's answer exposed.

Both clients offered PIN setup identically on every card. A USD cardholder opened Card PIN, was
told it was "used for POS, ATM & online purchases", chose four digits, confirmed them, and was
then congratulated and informed that no card machine would ever ask for it. The information
existed all along — the currency is on the card — and was simply withheld until after the
customer had committed to a secret.

So the capability is now derived per card, server-side, and sent with every card:

- `cardPinSupported({ currency, issuedBy })` answers it **synchronously**, with no provider
  call, by reading the adapter's declared `cardPinCurrencies`. `setCardPin` delegates to the
  same function, so the check and the setter cannot disagree — a client can never be told a PIN
  is supported and then be refused.
- `toSafeCard` exposes it as `issuerHoldsPin`, alongside `state`, `stateLabel`, `canUnfreeze`
  and `freezeMessage`. Derived in one place for the same reason as those: it is one rule and
  there are two clients.
- Both clients read it as `!== false`, never as a truthy check. An older client or a
  mid-deploy response omits the field, and the correct behaviour then is the previous optimistic
  one — a truthy read would tell every customer their PIN was PulsePay-only because a field was
  missing, which is its own false statement.
- The web PIN-entry screen carries a visible notice before any digit is typed; both clients'
  settings rows stop advertising "POS & ATM" for such a card.

`false` does **not** mean PulsePay's card PIN is useless — it still gates the card actions
PulsePay itself performs. It means the PIN is ours, not the issuer's, and the copy now says
exactly that.

The PIN is never logged, never returned, and never stored in cleartext. `toSafeCard` exposes
only `hasCardPin` and `issuerHoldsPin` — never the hash — and the issuer error path reports the
operation name and nothing derived from the PIN.

---

## 7. Schema changes

`migrate_swerv.ts`, run at boot (non-fatal), all statements idempotent.

### `virtual_cards.provider` — the important one

A card did not record who issued it; the issuer was re-derived from `currency` on every
call. That is correct only while a currency has one issuer for all time, and USD issuance
is moving from the issuer to Swerv.

Under the old scheme, flipping `PROVIDER_CARD_ISSUING_USD` would **retroactively
re-address every USD card ever issued**. Freezing a a card held at a previous issuer would send its
the issuer card id to Swerv, take a 404, and record a FAILED freeze on a card still perfectly
spendable at the issuer. A customer pressing "freeze" on a card they believe is compromised
and being told it worked is exactly the outcome `cards/status.ts` exists to prevent.

`getCardProvider(currency, issuedBy)` now prefers the recorded issuer, falling back to
currency routing for legacy rows and for an unrecognised value (loudly — a typo in one
column must not make a card permanently unmanageable). Threaded through
`cards/lifecycle.ts` (both `transition` and `reconcileCard`) and the `/reveal` route.

Backfill sets `'swerv'` for every non-fabricated card, since that is where they all went.
`MOCK-`/`PENDING-` cards are left NULL — they exist at no issuer, which is what
`lifecycle.isProviderBackedCard` already assumes.

### `provider_customers`

Issuer identity lived in `users.allawee_customer_id` / `allawee_status`, read from about
ten places including that issuer's webhook owner lookup. With two issuers that is wrong: a
Swerv customer id written there would be found by that issuer's handler and treated as an
the issuer customer, and a user with an identity at both issuers has nowhere to put the second.

`provider_customers` is keyed `UNIQUE (user_id, provider)` — which is also the concurrency
control, since `saveProviderCustomer` upserts through `ON CONFLICT`. The legacy columns are
still dual-written for the issuer, so no existing reader changes. `users.id` remains the only
identifier PulsePay reasons about internally.

This also fixed a latent bug: the create-card route's precondition was
`!user.allaweeCustomerId`, so a user who already held another issuer's card would be **skipped**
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

### `card_obligations` + `card_obligation_recoveries`

A recoverable customer debt, and one audit line per instalment recovered against it. Raised
when a provider reverses a withdrawal it had already confirmed and the naira has already been
credited. `UNIQUE (source, source_ref)` is what makes "posted to the ledger exactly once" a
database guarantee — a redelivered reversal cannot raise a second debt for one withdrawal.

Denominated twice on purpose: `amount_ngn` is the authoritative debt (what the customer
actually received) and `amount_usd` is the figure the provider reconciles against.
`outstanding_ngn` is maintained alongside `recovered_ngn` rather than derived on read, so the
restriction check is one indexed predicate.

The recoveries table exists separately because one debt settled over three top-ups needs three
explanations. A running total would overwrite the previous answer, and "never debit a wallet
without recording exactly why" means each debit keeps its own.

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
| `SWERV_AMOUNT_UNIT` | `minor` | Confirmed by Swerv. Only `major` overrides. See below |
| `SWERV_ALLOW_MONEY_MOVEMENT` | `true` | Kill switch for fund/withdraw. Only an explicit `false` disables. See §9 |
| `SWERV_REQUEST_TIMEOUT_MS` | `PAYMENT_REQUEST_TIMEOUT_MS` or 30000 | Per-request abort |
| `PROVIDER_CARD_ISSUING_USD` | `the issuer` | Set to `swerv` to route USD cards to Swerv |

Credentials are read only through `paymentConfig` and never leave the server. The startup
log reports configuration state, the active card product and the amount-unit assumption
without printing any secret.

### `SWERV_AMOUNT_UNIT`

**RESOLVED: the smallest currency unit.** `$10.00` is sent as `1000`, and a balance of
`1000` reads back as `$10.00`. Swerv confirmed this on 2026-08-31 and again on 2026-09-05.
`minor` is therefore the default and `SWERV_AMOUNT_UNIT=major` is the only thing that
disables the conversion.

**Swerv's own documentation still contradicts the answer**, which is why this section stays
rather than being deleted. If you read the Create Card page and conclude our code is wrong,
read this first:

- Create Card: *"amount is expressed in the currency's major unit. For example, 1000 means
  NGN 1,000, not 1,000 kobo."* — **still live on their docs site, and wrong per the vendor's
  own written confirmation.**
- Card overview, Fund/Withdraw: *"The amount to fund in the smallest currency unit."* — correct.
- Wallet samples annotate balances as *"in the smallest currency unit"* — correct.

Those cannot both be true without a per-endpoint rule, and the spec types every one of these
fields as a bare number with no unit declared. For USD the difference is 100×, so this is not
a tidiness question: a $10 card funded as `1000` major units is $1,000.

The conversion is quarantined in `amounts.ts` — every crossing goes through
`toWireAmount`/`fromWireAmount`, so there is one file to change and one test file pinning it.

Two guards worth knowing about, because the direction of both matters:

- **Only the exact string `major` disables the conversion.** It used to be the inverse (only
  `minor` enabled it), which meant a typo silently sent amounts a hundred times too small.
  Now a typo is inert and lands on the confirmed behaviour.
- **The override is reported at startup, not silent.** `PaymentConfig` calls
  `describeAmountUnit()` and logs a warning naming the override as *contrary to Swerv's
  confirmation*, so a deployment running the escape hatch says so out loud. That log had
  been written and wired into nothing; `swervAmountUnit`, not the raw env var, is what both
  the log and the conversion read, and `swervAmountUnitLog.test.ts` pins that they cannot
  drift apart.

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
| **Pricing**: $3 issuance, $2.00 maintenance, no markup on our own fee | `fees.test.ts` |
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

**Three of the original ten remain**, and none of them blocks the integration. The question the
third round raised (item 11, `/fund` settlement) is now answered and closed. Every item
below is either resolved (struck through, kept for the reasoning) or handled by a named
conservative assumption whose fix is a single change. **Nothing has been silently guessed.**

Two asks are still worth putting to Swerv, neither of them blocking:

1. **HMAC on the money-relevant standard events** (item 4). Confirmed as not available and
   "being considered", with no committed date. Shared-secret auth is replayable by
   construction, so today the idempotency key is the only thing standing between a captured
   delivery and a duplicate wallet credit.
2. **An originating transaction id on `card.charges`** (item 2). Swerv have confirmed none
   exists and that they intend to add one. Until then PulsePay absorbs decline fees it cannot
   attribute rather than billing a guessed customer, so this costs us money rather than
   risking theirs — the field names are already declared and the code starts working the day
   it ships.

The asks that *were* on this list are all answered: the withdraw response carries a
`transaction_id` (item 5), there is no USD card PIN (item 10), and `/fund` settles synchronously
with a `COMPLETED` response (item 11). Flagging item 11 rather than guessing was worth it — the
answer turned out to be the *opposite* of withdrawal's, so the "reuse the withdrawal template"
inference would have built a pending pipeline the provider does not need.

1. ~~**Amount units.**~~ **RESOLVED, TWICE** — Swerv confirmed amounts are in the **smallest
   currency unit** on 2026-08-31, and confirmed it again on 2026-09-05 when re-asked because
   their Create Card page still said the opposite. `toWireAmount`/`fromWireAmount` convert by
   default; `SWERV_AMOUNT_UNIT=major` remains only as a no-deploy escape hatch, because a wrong
   answer here is a 100× error on customer money.

   **Do not "fix" this by reading their docs.** The Create Card page still states the major-unit
   rule as an explicit correction (*"not 1,000 kobo"*), which reads as deliberate and is the
   most convincing wrong answer in the whole integration. The vendor's written confirmation
   overrides it. See §8 for the guards that make a mistaken override loud rather than silent.

2. ~~**`card.transaction` identifiers.**~~ **RESOLVED** — `transaction_id` is the unique
   transaction identifier and `card_id` identifies the card; the sample's duplicated
   `id`/`card_id` was a documentation error. `reference` is retained for reconciliation only.

   ~~One thing this did NOT settle: which identifier links a `card.charges` event back to its
   transaction.~~ **ANSWERED, and the answer invalidated our workaround.** None of them does.
   `card.charges.reference` identifies the separate fee transaction debited from the business
   wallet, and Swerv were explicit that card id, merchant details and timestamps "should not be
   treated as a definitive causal match".

   The workaround had been to store both identifiers on the failure row and let the promotion
   match on either. That was wrong in the dangerous direction — it could charge a customer for
   another customer's decline — and has been removed. Promotion now requires an
   explicitly-source-named field, which Swerv intend to add. See
   [An unattributable decline fee](#an-unattributable-decline-fee) for what changed and why the
   freeze protection had to be decoupled from it.

3. ~~**Webhook event identity.**~~ **RESOLVED** — the key is `event + transaction_id + status`.

   Worth recording *why* this mattered more than it looked: our synthesised key had included
   `amount` and `updated_at` as well. Extra fields make a key MORE unique, so a redelivery
   carrying a refreshed `updated_at` would have derived a new key, missed the duplicate
   check, and been processed twice — crediting a customer's wallet twice for one withdrawal.
   Narrowing to exactly Swerv's three fields fixed that. `webhookEvents.test.ts` pins it.

4. ~~**Webhook signing for standard events.**~~ **ANSWERED — no, and re-confirmed.** Standard
   financial webhooks are shared-secret only (`X-SWERV-SECRET` over HTTPS), validated before any
   event is processed; HMAC remains specific to `card.contactless.activation`. Swerv's third
   round added the roadmap position: HMAC signing "is being considered as a security
   enhancement, but there is no committed release date yet."

   Recorded because this is a place where a well-intentioned change would cause an outage.
   Generalising the existing HMAC verifier to all Swerv webhooks would reject every genuine
   financial delivery, and the symptom would look like a Swerv failure rather than ours. A test
   now asserts a financial event is accepted on the shared secret alone.

   Accepted, with the consequence stated plainly: **a static shared secret is replayable by
   construction**, so replay resistance rests entirely on the idempotency key and the
   `UNIQUE(event_key)` constraint behind it. That is why question 3 was not a cosmetic
   detail. `constantTimeEquals` hashes both sides to 32 bytes before `timingSafeEqual`, so
   the comparison is constant-time and cannot throw on a length mismatch. **Still worth
   asking for**: HMAC on the money-relevant events would make this defence in depth rather
   than the only line.

5. ~~**Settlement semantics for withdrawal.**~~ **RESOLVED** — a 200 means accepted and
   processing. The authoritative confirmation is the `card.transaction` webhook with
   `category: WITHDRAW`, `status: COMPLETED`, `type: DEBIT`, sent once the funds have reached
   the Swerv business USD balance. The assumption the withdrawal flow was built on was
   correct; all three conditions are now checked explicitly.

   The same round added a fact that **corrected a real bug**: withdrawn funds arrive net of
   any configured withdrawal fee, so the settling amount can be less than what left the
   card. Matching on exact amount would have refused every real settlement. See
   [The net-settlement trap](#the-net-settlement-trap).

   ~~*Still worth asking:* can the withdraw **response** carry a `transaction_id`?~~
   **ANSWERED — it already did.** The response includes a `transaction` object with `id` and
   `reference`, and the settling webhook's `transaction_id` matches the `id`. Our own adapter
   comment asserted the opposite, and the response was being discarded unread.

   So settlement matching is now a lookup rather than an inference. The one-in-flight-per-card
   index is kept — it still makes "no conflicting pending withdrawal" a database guarantee, and
   the ambiguous fallback is still reachable while the id can legitimately be null. See
   [Correlating a withdrawal by its transaction id](#correlating-a-withdrawal-by-its-transaction-id).

6. ~~**A withdrawal reversal after the customer has spent the proceeds.**~~ **ANSWERED** —
   recover from future credits, keep the remainder as an explicit outstanding obligation, and
   apply a financial-recovery restriction rather than locking the account. Implemented as
   `card_obligations` — see [A reversal after the money has been spent](#a-reversal-after-the-money-has-been-spent).

   **The USD-wallet question is RESOLVED: PulsePay will not introduce one.** USD stays on the
   card, within the Cards section; the existing NGN wallet and internal ledger remain the
   source of truth for PulsePay-side money movement.

   So recovery draws on the naira wallet, which is both where the money went and the only
   balance PulsePay can actually spend — a card balance is the *provider's* figure, and
   debiting it would desynchronise us from Swerv. The earlier USD-then-NGN ordering and its
   `usdRecoverySource` stub have been **removed** rather than left in place: a function
   returning null under a comment saying it will work "the day a USD wallet exists" is worse
   than no function at all once that day has been ruled out. `card_obligation_recoveries` lost
   its `amount_usd` and `fx_rate` columns for the same reason, and a test now asserts recovery
   never touches a card balance.

10. ~~**A card PIN for USD cards.**~~ **ANSWERED — there is none.** There is no
    PIN-management API for USD Visa or Mastercard virtual cards; `PATCH /cards/{id}/pin` is NGN
    Verve only. Swerv's framing matters as much as the fact: those cards "are intended for
    online/card-not-present transactions and are not expected to require a card PIN", and if a
    merchant prompts for a PIN on one, "that payment flow may not be supported".

    They also volunteered a distinction worth writing down: **the contactless activation OTP is
    not the card PIN.** Treating it as one would be both wrong and a disclosure risk, which is
    why `handleContactlessActivation` never persists it.

    `cardPinCurrencies = ["NGN"]` is therefore settled fact rather than a cautious guess. The
    real gap this exposed was in the UI: both clients offered PIN setup identically on every
    card and only admitted on the **success** screen that no terminal would ask for it — so a
    USD cardholder invented a secret, was congratulated, and then told it was pointless.
    `toSafeCard` now derives `issuerHoldsPin` for every card, so the customer is told before
    choosing. See [§6b](#6b-card-pin).

11. ~~**Does `POST /cards/{id}/fund` settle synchronously?**~~ **RESOLVED (2026-09-01)** —
    **Yes.** Swerv confirmed: "`POST /cards/{id}/fund` returns a COMPLETED response when the
    funding is successful, and the card balance is updated immediately."

    So funding and withdrawal are NOT symmetric, and the instinct to reuse the withdrawal
    template would have been wrong. Withdraw is accepted-not-settled and confirms on a
    `WITHDRAW` + `COMPLETED` webhook; fund settles in its own response. There is no
    pending-funding pipeline, and there should not be one.

    **What the answer exposed.** The note above said "nothing is fabricated" because
    `fundVirtualCard` re-read the card from Swerv. That was true of the *adapter* and false of
    the *route*: the route ignored the returned DTO entirely and incremented
    `virtual_cards.balance` locally by the quoted USD amount. Worse, the adapter typed the fund
    response as `SwervSuccessResponse` (`{ message }`) and **discarded it**, so the only thing
    that could fail a funding was an HTTP-level throw — a 200 whose body said `FAILED` or
    `PENDING` was recorded as a completed funding, against a wallet that had already been
    debited. Swerv's answer is what made that response authoritative and therefore worth reading.

    **What changed** (see `payment/adapters/swerv/fundSettlement.ts`):

    - The response is typed `SwervTransactionEnvelope` — the type `types.ts` already documented
      as the "body of `POST /cards/{id}/fund` and `/withdraw`", which withdraw used and fund
      never did.
    - `COMPLETED` settles. The card is credited, the debit is final, and `transaction.id` is
      stored on the `card_transactions` row as `provider_ref`.
    - A **named terminal status** (`FAILED`, `DECLINED`, `REJECTED`, `CANCELLED`, `REVERSED`,
      `EXPIRED`) refunds the wallet, which is the pre-existing compensating path.
    - **Everything else does NOT refund.** A timeout, a 5xx, a `PENDING`, an unrecognised
      status, or a missing transaction object leaves the outcome unknown — and Swerv having
      confirmed funding is synchronous means an unknown answer may still mean the money moved.
      Refunding then would leave the card funded at the issuer AND the naira returned, i.e.
      PulsePay buying the customer's dollars. These raise a `critical`
      `card_funding_indeterminate` event, answer the customer `202 FUNDING_CONFIRMING`, and wait
      for a human. Same asymmetry as `isIndeterminate` on the withdrawal path, which retains the
      hold rather than releasing it.
    - Because funding now credits synchronously AND a `card.transaction` / `category: FUNDING`
      event still arrives afterwards adjusting the balance by a **relative delta**, the webhook
      would have credited the same funding twice. `isFundingCategory` + the stored
      `provider_ref` make the two the same event; a funding already recorded synchronously is
      ignored rather than re-applied.

    **Not changed:** withdrawal. It remains asynchronous and still settles only on
    `WITHDRAW` + `COMPLETED`, with `card_withdrawals`, `PENDING` → `CONFIRMED`, `NEEDS_REVIEW`
    and the stale-pending sweeper untouched.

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

1. Deploy. Nothing changes: `PROVIDER_CARD_ISSUING_USD` still defaults to `the issuer`, the
   migration is additive, and Swerv is inert without credentials. The only behaviour that
   changes for existing customers is the **$2.00 maintenance fee** (from $1.50) and the
   **FX conversion fee now applied on withdrawal** — both are pricing changes and should be
   announced rather than shipped quietly.
2. Confirm the migration ran: `provider_customers` (with the three KYC columns),
   `card_kyc_sync`, and `virtual_cards.provider` backfilled to `the issuer` for existing
   non-mock cards.
3. Set the Swerv sandbox credentials and the webhook secret. Check the startup log and
   `checkProviderHealth` (a real authenticated `GET /business`, so a pass proves the whole
   chain).
4. Set `PROVIDER_CARD_ISSUING_USD=swerv`. Existing the issuer cards keep working because they
   record their issuer in `virtual_cards.provider`, and every operation on an existing card
   — freeze, unfreeze, terminate, status read, reveal, funding, withdrawal, merchant tokens,
   transaction reads — resolves the issuer from that column rather than from the currency.
   Cards issued before the column existed fall back to currency routing, the old behaviour.
5. Backfill KYC for already-verified customers: `enqueueAllApprovedTiers` is idempotent, so
   a one-off script over Tier 2+ users is safe. Watch `card_kyc_sync` for `abandoned` and
   `skipped` rows — the latter will include anyone whose identity is `SIMULATED`.
6. Work through the sandbox list in §10.
7. Open a Swerv live test account and work through the live-only list in §10.
8. During the live card test, watch two tables specifically. **`card_withdrawals`** should
   show no `NEEDS_REVIEW` rows — those are withdrawals Swerv never confirmed — and
   `provider_settled_amount` will reveal Swerv's own withdrawal fee, which is the figure to
   reconcile the business balance against. **`card_failures`** should show `provider_reason`
   values that classify to something other than `OTHER`; a run of `OTHER` means Swerv's real
   decline reasons are not being matched, and PulsePay is absorbing $0.50 fees it could
   legitimately pass on. Both are cheap to check and expensive to discover later.
9. Remaining items in §11 (card status vocabulary, USD Mastercard `DEFAULT`, Swerv's KYC tier
   ceiling) are worth closing before heavy production traffic but none blocks go-live.
10. Point `SWERV_BASE_URL` at production once Swerv's own go-live checklist is complete.

### Monitoring

- `card_kyc_sync` where `status IN ('abandoned', 'failed')` — customers who cannot get a
  card, with the reason.
- `provider_customers` where `card_eligible IS NULL` and `synced_kyc_tier >= 2` — submitted
  and awaiting Swerv's verdict.
- `card_webhook_events` where `process_status = 'failed'` — events that need deliberate
  replay.
- The `card-kyc-sync` cron line in the logs reports counts per pass.

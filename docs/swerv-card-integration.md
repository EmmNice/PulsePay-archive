# Swerv (Swervpay) USD virtual cards

Status: **implemented against Swerv's published contract, sandbox-ready, not routed by
default.** Card infrastructure only — money movement, pricing and fees are deliberately
out of scope and gated off (see [Deliberately not implemented](#deliberately-not-implemented)).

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

## 5. Schema changes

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

### `card_webhook_events` audit columns

Added `provider`, `raw_payload` (jsonb), `signature_verified`, `process_status`,
`process_error`, `processed_at` to the table that already carried the `UNIQUE(event_key)`
mutex — so one table gives both idempotency and an auditable record.

---

## 6. Configuration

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
| `SWERV_ALLOW_MONEY_MOVEMENT` | `false` | Enables fund/withdraw — see §7 |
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

## 7. Deliberately not implemented

### Money movement

`POST /cards/{id}/fund` and `/withdraw` are implemented in `SwervClient` and reachable
from the adapter, but **gated behind `SWERV_ALLOW_MONEY_MOVEMENT` (default off)**. With it
off they throw `UnsupportedOperationError` naming the flag.

This is a product gate, not a technical one. What does not exist yet is a decision about
what funding a Swerv card *means* in PulsePay's ledger: which wallet is debited, in which
currency, at what FX rate, carrying which fee, and what happens to the customer's money if
the provider call times out after the debit.

PulsePay's own history is the argument for not guessing. `card_provider_adapter.ts` records
that USD funding once credited the issuer *before* debiting the wallet; `cards/fx.ts`
records an FX spread computed in the wrong currency that under-reported revenue by roughly
the exchange rate. Both were ordering-and-units mistakes in exactly this code path.

A note for whoever enables it: Swerv's withdraw moves funds from the card to the
**business** account, not to a customer wallet. Crediting the customer is a separate
PulsePay step, and a withdrawal should stay PENDING until a confirming `card.transaction`
webhook arrives — not credited when the call returns.

Note the consequence for issuance, which is deliberately **not** gated: with
`PROVIDER_CARD_ISSUING_USD=swerv` and money movement off, a card can be issued — and
PulsePay's own issuance fee charged — for a card that cannot then be funded. That is the
correct trade for sandbox work, which is the point of this integration, and it is wrong in
production. It is not blocked, because blocking it would make the sandbox testing
impossible; instead the startup log warns whenever that combination is configured, and
escalates the wording when the base URL points at production. The rollout order in §10 is
what keeps it out of production.

### Fees and pricing

Nothing in this integration prices anything. `card.charges` events are recorded as `FEE`
rows against the card for visibility and reconciliation, and are **not** recharged to the
cardholder — whether a Swerv decline or cross-border fee is absorbed or passed on is a
pricing decision.

### Refused outright

| Operation | Why |
|---|---|
| `listVirtualCards` | `GET /cards` is business-wide and the card object carries no customer id, so Swerv cannot answer "which cards belong to this user". `virtual_cards` is the authority. Returning `[]` would be a false statement that the user owns no cards. |
| Merchant tokens | Swerv documents no tokenised-merchant API |
| `terminateCustomerCards` | No bulk endpoint. `POST /customers/{id}/blacklist` exists but is a different action with different consequences; substituting it would be a lie about what happened |
| All banking | Swerv offers payouts, wallets, collections, bills, bank resolution and BVN lookup. 9PSB owns every one of those here. Two sources of banking truth is a ledger problem; two sources of identity truth is a compliance problem |

---

## 8. Sandbox test plan

Set the credentials, leave `SWERV_BASE_URL` at its sandbox default, and set
`PROVIDER_CARD_ISSUING_USD=swerv`. Create a webhook in Swerv's dashboard pointing at
`https://<host>/api/webhooks/swerv`, copy the secret into `SWERV_WEBHOOK_SECRET`, and use
their **Send test** button first.

Automated coverage today — 303 tests, `pnpm --filter @workspace/api-server test`:

| Requirement | Where |
|---|---|
| Auth: Basic → Bearer, token caching, single-flight refresh, expiry edge cases | `SwervClient.test.ts` |
| Token expiration / refresh, 401-retry-once, no infinite loop | `SwervClient.test.ts` |
| API errors by status, timeouts, invalid requests, non-JSON responses | `SwervClient.test.ts` |
| Credentials never in errors | `SwervClient.test.ts` |
| Card creation, product validation, async/pending path | `SwervAdapter.test.ts` |
| Card retrieval, freeze/unfreeze/terminate | `SwervAdapter.test.ts` |
| Transaction retrieval: approved, declined, failed, reversed | `SwervAdapter.test.ts`, `status.test.ts` |
| Sensitive-data handling; AES round-trip against Swerv's own scheme | `cardDetails.test.ts` |
| Signature/secret verification, fail-closed, replay window | `webhookEvents.test.ts` |
| Duplicate webhooks, concurrent duplicates, APPROVED-then-REVERSE | `swervWebhook.test.ts` |
| Contactless code never persisted | `swervWebhook.test.ts` |
| Issuer pinning across a routing flip | `currency-provider-routing.test.ts` |

Remaining to exercise against the live sandbox, since they need real provider behaviour:

1. `POST /customers` + tier-1 KYC with a sandbox BVN — confirm the accepted shape.
2. `POST /cards` USD/VISA/DEFAULT — confirm the combination is accepted and note how long
   `card.created` takes.
3. `GET /cards/{id}` — **confirm `encrypted_details` decrypts with the documented key/IV**,
   and whether `card_number`/`cvv` are also populated.
4. Freeze → `GET` → confirm `freeze: true` with `status` unchanged, which is the assumption
   the status mapper is built on.
5. Unfreeze, then terminate; confirm the post-terminate `status` value.
6. `GET /cards/{id}/transactions` — capture the real shape, especially whether `id` is a
   transaction id (see question 3 below).
7. Webhook delivery for each event; replay one from the dashboard and confirm the second
   delivery is recorded as a duplicate with no second effect.

---

## 9. Questions for Swerv

These are the items that are genuinely unclear or production-critical after reading the
documentation. Each one is currently handled by a conservative assumption, named so the fix
is a single change.

1. **Amount units.** Create Card documents `amount` as the currency's major unit; the
   Fund/Withdraw prose says smallest unit. Which applies to `POST /cards/{id}/fund`,
   `/withdraw`, `TypesBusinessVirtualCard.balance` and
   `TypesBusinessVirtualCardTransaction.amount`? *(Assumed major throughout;
   `SWERV_AMOUNT_UNIT=minor` flips it.)*

2. **Webhook event identity.** Standard events carry no `id` and no `X-SWERV-Event-Id`, and
   the shared-secret header is constant. Is there a per-delivery identifier we should
   deduplicate on? If not, is a redelivery guaranteed byte-identical? *(We synthesise a key
   from event type plus identifying fields including status.)*

3. **`card.transaction` identifiers.** The documented sample shows `id` and `card_id` with
   the same value (`card_123456789`), which looks like a copy-paste error. Which field
   carries the transaction's own id, and is `reference` unique per transaction or shared
   across an authorisation and its reversal? *(We treat `reference` as the transaction key
   and include `status` in the dedupe identity.)*

4. **Card status vocabulary.** The spec does not enumerate
   `TypesBusinessVirtualCard.status`; only `"ACTIVE"` appears in samples. What is the full
   set, particularly during issuance and after termination? And is `freeze: true` with
   `status: "ACTIVE"` the correct reading of a frozen card? *(Unknown values map to
   `pending`; the freeze boolean takes precedence.)*

5. **Terminate verb.** OpenAPI declares `POST /cards/{id}/terminate`; a cURL sample on the
   same page shows `PUT`. *(Using POST.)*

6. **Token lifetime.** `token.expires_at` is nullable. What is the actual access-token
   lifetime, and is there a refresh endpoint or is re-authenticating via `POST /auth` the
   intended path? *(10-minute fallback, 1-hour cap, 401-retry-once.)*

7. **Sandbox card-transaction simulation.** Sandbox simulate-credit endpoints exist for
   wallets, collections and checkouts, but there is no documented equivalent for cards. How
   do we generate an approved, declined, failed and reversed **card** transaction in
   sandbox? Without this, the transaction and reversal paths cannot be exercised end to end
   before production. **This is the main blocker for completing sandbox sign-off.**

8. **Webhook signing for standard events.** Is HMAC signing (as used for
   `card.contactless.activation`) available for all card events? A static shared secret is
   replayable, and we would prefer signatures on the money-relevant events.

9. **Settlement semantics for withdrawal.** When `POST /cards/{id}/withdraw` returns 200,
   have funds settled to the business account, or is a subsequent `card.transaction` with
   `category: WITHDRAW` the settlement confirmation? *(Needed before enabling money
   movement.)*

10. **USD MASTERCARD as LITE only.** Is that constraint current? If we wanted Mastercard
    USD cards, LITE requires `phone_number` and a document — is a NIN acceptable, and are
    document images required or optional?

---

## 10. Rollout

1. Deploy. Nothing changes: `PROVIDER_CARD_ISSUING_USD` still defaults to `allawee`, and
   the migration is additive.
2. Confirm the migration ran — `provider_customers` exists and `virtual_cards.provider` is
   backfilled to `allawee` for existing non-mock cards.
3. Set the Swerv sandbox credentials and the webhook secret. Check the startup log line and
   `checkProviderHealth` (which performs a real authenticated `GET /business`, so a pass
   proves the whole chain rather than just that the host resolves).
4. Work through §8 in sandbox.
5. Resolve questions 1, 3, 4 and 7 before production; 9 before enabling money movement.
6. Flip `PROVIDER_CARD_ISSUING_USD=swerv`. Existing Allawee cards keep working because
   they record their issuer in `virtual_cards.provider`, and every operation that touches
   an existing card — freeze, unfreeze, terminate, status read, reveal, funding,
   withdrawal, merchant tokens and transaction reads — resolves the issuer from that
   column rather than from the currency. Cards issued before the column existed fall back
   to currency routing, which is the old behaviour.
7. Point `SWERV_BASE_URL` at production only after Swerv's own go-live checklist is
   complete.

Money movement stays off until the ledger and fee rules are defined and written down.

# PulseGifts — gift cards, as a pure white label

**Status:** provider foundation merged and deployed, product disabled. Phases 2–4 outstanding.
**Customer-facing name:** **PulseGifts**. **Surface:** under **Services**.
**Fulfilment house:** one third party, named nowhere a customer can read.

---

## The one rule this feature is built around

A customer buys **a PulseGifts voucher from PulsePay**. The company that actually issues it is our
operational detail, and its name is banned from rendered copy in both apps by
`no-vendor-names-in-ui.test.ts` — which now carries three entries for it (the branding, the spelling
their own docs use, and the domain, because a catalogue image URL would put the vendor on screen
without anybody typing the name).

Three consequences that are easy to get wrong later:

1. **Download orders only.** The provider's API also has `POST /v2/orders/recipients`, which emails
   each voucher itself — from their domain, with their template and branding. It is the more
   convenient endpoint and it is the one thing a white label cannot use. `suregifts.ts` does not
   contain that path, and a test asserts its absence rather than trusting a comment.
2. **Their order number is not customer-facing.** `data.orderNumber` identifies us to them. Our own
   `providerReference` is the customer-quotable one, and the database column carries a `COMMENT ON`
   saying so.
3. **Catalogue strings arrive at runtime.** The product names come from their catalogue, so the
   vendor-name sweep cannot see them — it reads source, not API responses. Phase 2 must sanitise
   product names before they reach a transaction note or a receipt.

### Naming: PulseGifts outside, "voucher" inside

The table is `voucher_orders`, the control key is `vouchers_enabled`, the module is `vouchers/`. That
is deliberate:

- A `bank_controls` key is **data**. Renaming it later means migrating a row an operator may already
  have set, and a half-migrated flag on a money-moving product is one that is off while reading as on.
- The domain word is the stable one. Marketing names change; "a voucher with a code and a PIN" does
  not. `vault_enabled` backs the Discipline Vault for the same reason.

Admin surfaces may **label** the control PulseGifts while its key stays `vouchers_enabled`.
`vouchers/brand.ts` is the single source of truth for the name; each client mirrors it as a named
constant, the way `RECEIPT_PLATFORM_LINE` is mirrored across the three packages.

---

## Phase 1 — done

| Piece | Where |
| --- | --- |
| Provider client: transport, Basic auth, deadlines, five-valued classifier, paged catalogue, amount validation, redaction | `api-server/src/suregifts.ts` |
| Inbound webhook verification: HMAC-SHA-512, parsing, idempotency keys | `api-server/src/suregiftsWebhook.ts` |
| Host registry (staging / live) | `payment/config/providerEnvironment.ts` |
| Credentials + `isLive` derived from the host | `payment/config/PaymentConfig.ts` |
| `voucher_orders` model | `lib/db/src/schema/models/vouchers.ts` |
| Boot migration, idempotent, with `COMMENT ON` | `api-server/src/migrate_vouchers.ts` |
| `vouchers_enabled` containment flag, **false** | `api-server/src/controls.ts` |
| Readiness entry, non-blocking | `api-server/src/readiness.ts` |
| Product name + surface | `api-server/src/vouchers/brand.ts` |
| Vendor denylist | `pulsepay-web/src/__tests__/no-vendor-names-in-ui.test.ts` |

Nothing customer-reachable exists yet, and the flag is closed.

### Phase 1b — corrections after reading the rest of the provider's documentation

Phase 1 was built from three documentation pages. There are nine, and the six unread ones contained a
status-code table and a webhooks specification. What that cost:

| Was | Is | Why it mattered |
| --- | --- | --- |
| `04` treated as "order not found" | `04` is **Duplicate reference**; `40` is Order not found | A requery answered `04` refunded the customer — while an order existed under that reference. Refunding a live bearer voucher is the single worst outcome available here. |
| Codes `01 · 02 · 10 · 24 · 27 · 28` unmapped → INDETERMINATE | Mapped explicitly | Four of them are safe instant refunds that were instead parking a customer's money for a human. |
| `02` indistinguishable from any other refusal | `floatExhausted` flag | It means OUR prepaid float is empty. Every purchase then fails identically until it is topped up, so it must page an operator — and must never be repeated to a customer as *their* balance being short. |
| `GET /v2/products` called once | Paged with `Limit` / `Skip` | One call returns at most **500** products and does not say more exist. A merchant at position 501 was silently unsellable. |
| Amount sent unvalidated | `isAmountAllowedForProduct` | Products constrain value by fixed `denominations` and/or `minValue`/`maxValue`. Violating that earns `10` *after* the debit. Also catches selling a USD product for a naira figure. |
| Webhooks absent entirely | `suregiftsWebhook.ts` | HMAC-SHA-512 over the raw body. An unverified `ORDER_UPDATED` lets an attacker mark orders issued or trigger refunds on vouchers they keep. |
| `balance` not modelled | `balance` + `balance_updated_at` | A gift card is **not** spend-once: partial redemption, split and merge are supported and `VOUCHER_UPDATED` streams the changes. `faceValue` answers "what did they buy"; only `balance` answers "what can they still spend". |
| Our cost not modelled | `provider_amount_due` | Their `amountDue` is "after discounts and fees", so it is neither face value nor what the customer paid. Without it the margin is unrecoverable from the database. |

**The documentation contradicts itself on `04`.** The Get Order endpoint page shows
`{"statusCode": "04", "message": "Order not found"}`; the API Response Contracts page defines `04` as
Duplicate reference and `40` as Order not found — transposed digits, which is exactly how the mistake
survives review. The code trusts neither page: `40` is a definite negative, and `04` is resolved by
corroborating the message. Uncorroborated, it is INDETERMINATE, and a test asserts `04` can **never**
reach FAILED without the words "not found" — because the two readings imply opposite actions.

100 tests across the three voucher suites.

### One more thing the API shape forces

Business failures come back as **HTTP 200** with a non-`00` `statusCode`. Only 401, 403 and 500 are
ever non-200. So `if (res.ok)` reads every single business failure as a success. Nothing in this
integration may trust an HTTP status alone.

### What the classifier decides, and why it has five values

`ISSUED · PENDING · FAILED · NO_ATTEMPT · INDETERMINATE`, total by construction — every unknown
status, missing status and unparseable body lands on INDETERMINATE, because the alternative default
(“failed”) refunds a customer who is holding a live voucher.

Two entries carry most of the weight:

- **`PARTIALLY_COMPLETED` → PENDING.** Some vouchers of a batch exist and others do not. ISSUED would
  commit a charge for a quantity we never received; FAILED would refund someone holding live
  vouchers. It goes to the reconciler — and orders are placed with `quantity: 1`, which makes the
  status nearly unreachable rather than merely rare.
- **`COMPLETED` with an empty `vouchers` array → INDETERMINATE.** A completed order with nothing in
  it is a contradiction, and the customer has already been debited. A database CHECK constraint
  enforces the same thing at rest: `status <> 'issued' OR voucher_code_encrypted IS NOT NULL`.

---

## Phase 2 — purchase, reveal, reconcile (server)

**Status: 2.1–2.4 shipped. 2.4b, the proactive float check and 2.6 are outstanding.**

| Piece | Where | State |
| --- | --- | --- |
| Cached, scrubbed catalogue | `vouchers/catalogue.ts` | done |
| Purchase, debit, auto-refund | `vouchers/routes.ts` + `vouchers/settle.ts` | done |
| Reveal behind a PIN step-up | `vouchers/routes.ts` | done |
| Data access, table guard, the one secret reader | `vouchers/store.ts` | done |
| Requery sweep + escalation | `vouchers/reconcile.ts` | done |
| Float alarm on `floatExhausted` | `vouchers/settle.ts` | done |
| Proactive float threshold sweep | — | **outstanding** |
| Webhook route (2.4b) | verification helpers exist in `suregiftsWebhook.ts`; no route yet | **outstanding** |
| Balance refresh (2.6) | `recordVoucherBalance` exists; nothing calls it | **outstanding** |

The three outstanding items are all accelerators or monitoring, not correctness: the sweep already
guarantees every order resolves, and `floatExhausted` already fires the moment a customer meets an
empty float. What is missing is noticing the float BEFORE a customer does, learning about a completed
order in seconds rather than minutes, and keeping a partially-redeemed card's balance fresh.

### 2.1 Catalogue

`catalogue()` — already paged — cached in PulsePay with an explicit TTL and an admin refresh. The
transport deliberately does **not** cache: a cache with no invalidation policy hidden inside an HTTP
module is how a delisted product keeps being sold.

Two things the caller owns:

- **Never cache a `truncated: true` result as authoritative.** It means pagination hit its page cap, so
  the list is incomplete.
- **Store `minValue`, `maxValue` and `denominations` with the cached product**, because the purchase
  path needs them to validate an amount before debiting.

Product names must be sanitised on the way in — see rule 3 above.

### 2.2 Purchase

Mirror the airtime route's middleware chain exactly:

```
isAuthenticated
idempotent("voucher.purchase", fingerprintOf({ body: ["productCode", "amount"] }))
checkSuspension · requireFundingAccount · requireService("vouchers_enabled")
requireNoLockout · financialLimiter · requireRecentActivity
requirePinForDebit(getUserId, "voucher_purchase")
enforceKycLimits · enforceComplianceLimits · enforceRecoveryRestriction
enforceFraudControls("voucher.purchase")
```

Then, in order:

1. **Confirm `voucher_orders` exists before debiting.** The boot migration is deliberately not
   fail-closed, so a deployment can be serving with the table absent. Debiting first would produce the
   worst shape available: wallet debited, gift card bought, code arriving nowhere.
2. Price server-side. Never trust a client amount. Then **`isAmountAllowedForProduct(product, amount,
   "NGN")` before the debit** — an amount the product does not accept comes back `10`, and a refused
   purchase the customer watched fail is worse than one we never started. The currency argument is not
   optional: the catalogue carries USD and GHS products, and ₦5,000 against a USD product orders a
   $5,000 voucher out of our float.
3. Mint the reference with `suregiftsOrderReference(transactionId)` and **persist it before the order
   call.** Never recompute it — `vtpass.ts` records what that costs, and here it means paying twice
   for one gift card.
4. `storage.debitWallet(...)` — the single chokepoint. Do not reimplement.
5. `bindMoneyInFlight(req, "voucher.purchase:tx=<id>")` the moment money has moved.
6. `createOrder(...)`, then act on the verdict:
   - `ISSUED` → `encryptPii` the code and PIN, store, status `issued`, return the voucher.
   - `PENDING` / `INDETERMINATE` → status `pending`. **Do not refund and do not retry.**
   - `FAILED` / `NO_ATTEMPT` → refund via the `refundUnvended` / `REFUND-<txId>` partial-unique-index
     pattern, status `refunded`.

A timeout is `INDETERMINATE`, never a failure.

### 2.3 Reveal

Copy `POST /api/cards/:cardId/reveal` wholesale — it is the closest existing analogue, because a
voucher code plus PIN is a bearer instrument exactly like a PAN plus CVV:

- `POST /api/vouchers/:id/reveal`, never GET (PIN in the body, never cacheable)
- `isAuthenticated · checkSuspension · financialLimiter · requirePinForDebit(getUserId, "voucher_reveal")`
- add `voucher_reveal` to the `TxnBiometricScope` / `WebauthnScope` unions
- `logSecurityEvent("voucher_code_revealed", …)` — the **fact**, never the credential
- `Cache-Control: no-store, no-cache, must-revalidate, private`
- decrypt at the last moment; a decrypt failure is a 500, never a fallback or a fabricated code
- bump `revealed_at` / `reveal_count`

### 2.4 Reconciliation

A sweep over `status = 'pending'` ordered by `last_requery_at NULLS FIRST` — the index exists for it,
and nulls-first stops a backlog starving the newest orders, which are the ones a customer is waiting
on. Each pass calls `getOrder(storedReference)` and applies the same verdict table, with a bounded
retry budget and an escalation to a security event once a row is old enough that a human should look.

The sweep is the authority regardless of webhooks, because a webhook that never arrives must not leave
a customer's money in limbo.

### 2.4b Webhook route

`POST /api/webhooks/suregifts`, public, using the verification helpers already in
`suregiftsWebhook.ts`:

1. `verifySuregiftsWebhookSignature(req.rawBody, req.headers.signature)` — `rawBody` is already
   captured globally in `app.ts`. **A re-serialised body never matches**, so the parsed object must not
   be re-stringified to hash it.
2. Invalid → `401` and stop. They do not retry a 401, which is correct: a bad signature will not
   become good.
3. `suregiftsWebhookIdempotencyKey(event)` → skip if already processed. They retry up to 5 times and
   count a timeout as failure, so duplicates **will** arrive, including after a success we answered too
   slowly.
4. Match on our stored `provider_reference`. An `ORDER_UPDATED` whose reference we do not recognise is
   logged and answered `200` — never used to create a row.
5. Reply within 2 seconds; queue anything slower.
6. Apply the same verdict table as the sweep. `CANCELED`/`FAILED` arrive with **no** `vouchers` array
   at all, so nothing may assume it is present.

The webhook is an accelerator, not the guarantee. It makes delivery feel instant; the sweep is what
makes it certain.

### 2.5 Float alarm

Vouchers are prepaid. `wallets()` gives our balance; `paymentConfig.suregifts.lowBalanceThreshold`
gives the line. An exhausted float fails orders that are otherwise perfectly valid, so it should alarm
before customers meet it — the same reasoning as the VTpass float check.

Two triggers, not one: the threshold sweep above, and **`classification.floatExhausted`** on any
purchase. The sweep can only fire as often as it runs; the flag fires on the first customer to hit an
empty float, and that customer is the one already waiting.

### 2.6 Balance refresh

`balance` and `balance_updated_at` are a **stored snapshot of a value the provider owns** — updated
from `VOUCHER_UPDATED` or a `voucherStatus()` read, and never decremented locally. Redemption happens
at a merchant till we have no part in, so any local arithmetic drifts the moment a redemption we never
saw goes through. The UI must show how stale the figure is rather than imply it is live.

---

## Phase 3 — the apps

Under **Services** on both clients, beside the other things a customer buys. Services is the hub for
"spend money on something", which is what a gift card is — as opposed to Money (move it) or Cards
(hold it).

- Mobile tile: `pulsepay-mobile/lib/homeActions.ts`, beside `Pulse Vault`.
- Web hub: the Services page, rendered through `NavGroupList`.
- Reveal UI mirrors the card-reveal sheet: hidden by default, PIN step-up, copy-to-clipboard, and an
  explicit warning that a revealed code is spendable by anyone who has it.
- Receipts: the existing receipt pipeline, with `PULSEGIFTS_NOTE_PREFIX` in the note. The voucher code
  **never** appears on a receipt — a receipt is shareable by design, and a shared bearer instrument is
  a spent one.

## Phase 4 — admin

Follow the bill-catalogue precedent (PulsePay-owned tables plus admin CRUD) rather than a raw kill
switch: which products are sellable, their display names, their margins. `kill-switches.test.ts`
records why — a kill-switch tab is "a worse answer than a proper per-biller editor".

Admin surfaces are the one place the provider may be named, and any file that does must be added to
`ADMIN_ONLY_FILES` so the reachability guards can prove it is not reachable from the customer app.

---

## Before this can be switched on

Three things, none of which the codebase can verify for itself:

1. `SUREGIFTS_PUBLIC_KEY` and `SUREGIFTS_SECRET_KEY` set — readiness reports this.
2. **This deployment's egress IP on the provider's allowed-IP list.** A correct key pair still fails
   from an unlisted address, and every call fails identically, which reads exactly like bad
   credentials. Railway egress is not stable by default, so this needs a static egress IP or a CIDR
   covering it. `classifySuregifts` names the allowlist in its 401/403 reason precisely so the next
   person does not lose an afternoon to it.
3. The `voucher_orders` table present — the migration is non-fatal, so a healthy-looking deployment
   can be missing it.

Then `vouchers_enabled = true`, per deployment, deliberately.

`SUREGIFTS_WEBHOOK_SECRET` is a fourth credential but **not** a fourth prerequisite. It is a separate
secret, minted per webhook URL in the provider's dashboard — not the API secret key, and not derivable
from it. Without it, purchases work and resolve on the sweep; only the instant push is lost. Readiness
reports it separately (`suregiftsWebhook`) for exactly that reason: reporting it under `suregifts`
would overstate a degradation as an outage.

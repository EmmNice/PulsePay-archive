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
| Provider client: transport, Basic auth, deadlines, five-valued classifier, redaction | `api-server/src/suregifts.ts` |
| Host registry (staging / live) | `payment/config/providerEnvironment.ts` |
| Credentials + `isLive` derived from the host | `payment/config/PaymentConfig.ts` |
| `voucher_orders` model | `lib/db/src/schema/models/vouchers.ts` |
| Boot migration, idempotent, with `COMMENT ON` | `api-server/src/migrate_vouchers.ts` |
| `vouchers_enabled` containment flag, **false** | `api-server/src/controls.ts` |
| Readiness entry, non-blocking | `api-server/src/readiness.ts` |
| Product name + surface | `api-server/src/vouchers/brand.ts` |
| Vendor denylist | `pulsepay-web/src/__tests__/no-vendor-names-in-ui.test.ts` |

48 tests. Nothing customer-reachable exists yet, and the flag is closed.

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

### 2.1 Catalogue

`GET /v2/products`, cached in PulsePay with an explicit TTL and an admin refresh. The transport
deliberately does **not** cache: a cache with no invalidation policy hidden inside an HTTP module is
how a delisted product keeps being sold.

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
2. Price server-side. Never trust a client amount.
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

The provider also has webhooks; the sweep is the authority regardless, because a webhook that never
arrives must not leave a customer's money in limbo.

### 2.5 Float alarm

Vouchers are prepaid. `wallets()` gives our balance; `paymentConfig.suregifts.lowBalanceThreshold`
gives the line. An exhausted float fails orders that are otherwise perfectly valid, so it should alarm
before customers meet it — the same reasoning as the VTpass float check.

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

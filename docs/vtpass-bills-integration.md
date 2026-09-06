# VTpass — airtime and data fallback

Status: **implemented against VTpass's published contract, sandbox-shaped, non-blocking.**
Registered behind 9PSB VAS and ahead of Flutterwave for **airtime and data only**. It reports
itself `unconfigured` for everything else, so the existing chain is untouched for electricity and
cable. It vends nothing until the credentials in [§1](#1-configuration) are set, and the
[operational prerequisites](#5-operational-prerequisites-only-you-can-clear) are cleared.

## The one constraint that shaped everything

**VTpass's `request_id` must begin with today's date and time in Africa/Lagos**, as
`YYYYMMDDHHII`, first 12 characters numeric. A stale date is refused with code `085`.

Every other bill reference in this codebase is a pure function of `(kind, transactionId)` —
`9PA000000000000042`, `FWA42` — so any code, at any later time, can recompute it and requery.
The whole reconciler is built on that. VTpass forbids it, and the two consequences are what the
adapter is designed around:

| | Consequence |
|---|---|
| **Requery** | A reference recomputed tomorrow is a *different string*. VTpass answers `015 INVALID REQUEST ID` — "never seen it" — which, read as failure, **refunds a delivered top-up**. |
| **Retry** | VTpass deduplicates on `request_id`, so re-paying under a freshly minted id is **a second purchase**, not a retry. |

So:

1. **The reference is written to the ledger *before* the HTTP call** (`claimVend`), not after it
   like the other two providers. A crash between `pay()` and a post-hoc stamp would leave a
   debited customer, a possibly-delivered top-up, and no string left with which to ask.
2. **The reconciler reads `transactions.gateway_transaction_reference`** and never rebuilds one.
3. **`transactions.bill_provider` now exists** — `psb-bills.ts` had been asking for it since
   Flutterwave was added. A VTpass reconciler cannot identify its own rows by reference shape, so
   it has to be told. The 9PSB and Flutterwave sweeps now exclude rows another provider owns
   while still picking up legacy rows where the column is `NULL`.

The claim is conditional on `bill_provider IS NULL`, which makes it the **duplicate-purchase
guard**: exactly one attempt can own a transaction, and a second `deliverBill` requeries the
stored reference instead of paying again. Its mirror is `releaseClaim` — when VTpass rejects the
request outright (empty prepaid wallet, product not whitelisted, bad credentials) nothing was
vended, so the claim is undone and the row is handed back to the chain clean.

Reference layout: `<YYYYMMDDHHII>VT<A|D><zero-padded txId>` — e.g. `202609051030VTA0000000042`.
The `VT` marker and the transaction id live in the *suffix* because VTpass insists the first 12
characters be numeric.

## 1. Configuration

| Variable | Required | Notes |
|---|---|---|
| `VTPASS_API_KEY` | yes | Sent on every request |
| `VTPASS_PUBLIC_KEY` | yes | **GET** auth (`/api/service-variations`, `/api/balance`) |
| `VTPASS_SECRET_KEY` | yes | **POST** auth (`/api/pay`, `/api/requery`) |
| `VTPASS_BASE_URL` | no | Defaults to `https://sandbox.vtpass.com`. Set `https://vtpass.com` to go live |
| `VTPASS_LOW_BALANCE_NGN` | no | Prepaid float alarm threshold, default `10000` |
| `VTPASS_SANDBOX_TIMEOUT_MS` | no | Default **`45000`** — measured, see §12 |
| `VTPASS_LIVE_TIMEOUT_MS` | no | Overrides `PAYMENT_REQUEST_TIMEOUT_MS` (30s) for VTpass only |
| `VTPASS_SANDBOX_STUCK_MS` | no | Sandbox terminal-resolution deadline, default 30 min |
| `PROVIDER_BILLS` | no | Defaults to `psb,vtpass,flutterwave`. Order *is* the configuration |

All three keys are required because VTpass splits authentication by verb. Holding only the POST
pair gives an integration that can vend but cannot read its own catalogue or balance, so
`enabled` demands the full set rather than failing later on one path.

**Sandbox is the default**, deliberately — same reasoning as the Swerv block. An incomplete
configuration fails visibly against a test system rather than quietly touching production, and
`isLive` is derived from the host in use so security reporting cannot be told one thing while the
HTTP client does another. Going live is one variable; there is no code change and no rebuild.

## 2. Response codes → what we do

`code: "000"` **does not mean success.** It means "processed — now read
`content.transactions.status`", which is `initiated`, `pending` or `delivered`. Only `delivered`
is a vend.

| Verdict | Codes | Action |
|---|---|---|
| `DELIVERED` | `000` + `delivered` | Complete the row, record the real cost |
| `FAILED` | `016`, `091`, `040`, `013`, `017`, `031`, `032` | Refund now — the provider stated a verdict |
| `NO_ATTEMPT` | `010`, `011`, `012`, `018`, `021`, `022`, `023`, `024`, `027`, `028`, `034`, `035`, `085`, `087` | Release the claim, fall through to the next provider — the request was rejected before any vend |
| `INDETERMINATE` | `099`, `014`, `019`, `089`, `001`, `015`, `030`, `044`, `083`, `000`+pending, timeouts, unreadable bodies, **anything unrecognised** | Mark `processing`. **Never refund, never re-pay.** The reconciler owns it |

The four the brief named are all `INDETERMINATE`, and two of them are the sharpest:

- **`014 REQUEST ID ALREADY EXIST`** is VTpass's *own* duplicate guard reporting that a request
  with this id was already **accepted**. Refunding on it gives away a delivered top-up.
- **`019 LIKELY DUPLICATE`** is VTpass refusing to double-charge us within 30 seconds.

`015` on a requery means VTpass has no record. Because the reference is written *before* the call
that genuinely can mean the request never arrived — but it can equally mean their records lag. Not
provable, so **not auto-refunded**; it ages into the same deadline policy as any other unconfirmed
vend (sandbox releases at 30 min, production escalates loudly at 24 h and moves nothing).

## 3. Pricing and the real cost

Customer pricing stays **provider-independent**, unchanged. The debit is computed before the
chain picks a provider — deliberately, because the amount a customer pays must not vary with a
provider's availability.

What is new is that the *cost* is now measured rather than estimated. VTpass returns `amount`
(face value), `commission` (what they pay us) and `total_amount` (what our prepaid wallet was
actually debited). `total_amount` is the first genuine wholesale figure in this pipeline — 9PSB
VAS reports nothing comparable. `billProviderCost.ts` writes a `bill_provider_cost` revenue row
per vend with `wholesaleCost = total_amount` and `netMargin = customerPaid − total_amount`.

**A negative margin is recorded, not clamped, and logged at error level.** A fallback vend is
priced from the *primary* provider's economics, so if VTpass's rate is worse the real margin can
be below zero — and that is exactly the signal worth having. Sandbox example: ₦20 MTN airtime at
3.5% charges us ₦19.30 against a ₦19 customer debit, i.e. **−₦0.30**. Worth checking your
negotiated rates against 9PSB's before routing volume here.

## 4. Scope, and what is deliberately excluded

Airtime and data only.

- **Electricity and cable** — excluded because `billerCatalogue.ts` and `verifyBillerCustomer`
  call 9PSB **directly** rather than through the provider chain, so a VTpass-served cable
  purchase would still be *priced* from 9PSB's catalogue. That coupling has to be resolved first.
- **Education (WAEC) and insurance** — VTpass sells both; PulsePay has no `BillKind` for them,
  and `BillKind` is threaded through control keys, permission flags, fraud scopes, fee kinds,
  transaction types and both client apps. Adding a kind is a much larger change than adding a
  provider, and outside PulsePay's product scope.
- **Messaging** — VTpass sells an SMS API. Termii is **unchanged**. There is no `ISmsProvider`
  seam at all (`sms.ts` is Termii-direct with ~30 callers), so this would mean introducing one —
  and bundling it would couple an OTP-delivery security change to a money-path change. The
  pattern to copy if it is ever wanted is `email/registry.ts`, which is already
  provider-abstracted by capability rather than by vendor.

## 5. Operational prerequisites (only you can clear)

The code ships as cleanly "not configured" without these, and `GET /api/diag/vtpass` reports
each one.

1. **Sandbox and live API keys** — three per environment, from the API Keys tab on the VTpass
   profile. The secret and public keys are shown **once**.
2. **Server egress IP whitelisted** — code `027` refuses everything until VTpass whitelists it.
3. **Per-product whitelisting** — code `028`; each product must be enabled on the account.
4. **Prepaid wallet funded** — VTpass is prepaid. Code `018 LOW WALLET BALANCE` takes the whole
   fallback offline, and without monitoring the first sign is a customer's failed top-up.
   `/api/diag/vtpass` reports the balance and warns below `VTPASS_LOW_BALANCE_NGN`.
5. **Data product map** — airtime service IDs are defaulted (`mtn`, `airtel`, `glo`,
   `etisalat` for 9mobile), but **data cannot be**: PulsePay's data `productId` comes live from
   9PSB's catalogue and has no relationship to a VTpass `variation_code`. Unmapped plans report
   `unconfigured` and fall through rather than guessing a bundle the customer did not choose.

   ```
   GET  /api/admin/bills/mapping?provider=vtpass
   PUT  /api/admin/bills/mapping?provider=vtpass
        { "data": { "mtn:1001": "mtn-data:mtn-1gb-1000" } }
   ```

   Values are `serviceID:variation_code`. Get the codes from
   `GET /api/service-variations?serviceID=mtn-data`, or from step 1 of the smoke script below.

## 6. Testing

**Automated, every commit** — `vtpass-client.test.ts` (51) pins every documented response code to
a verdict individually; `vtpass-bills.db.test.ts` (46) drives the money paths against real
Postgres (PGlite) with a stubbed VTpass: success, pending, timeout, indeterminate, duplicate,
requery, failure, claim release, reconciliation, scope and cost.

**Against the real funded sandbox** — a stub can only prove we handle the shapes we *believe*
VTpass sends:

```
VTPASS_API_KEY=… VTPASS_PUBLIC_KEY=PK_… VTPASS_SECRET_KEY=SK_… \
  pnpm --filter @workspace/scripts run vtpass:smoke
```

It runs the same scenarios using VTpass's documented magic phone numbers (`08011111111` success,
`201000000000` pending, `300000000000` timeout, `400000000000` no response, `500000000000`
unexpected, anything else failed), plus a stale-date probe that confirms `085` is real, and a
requery of an id never sent. It **refuses to run unless the host is a sandbox** — it calls
`/api/pay`, and against live that buys real airtime with real money. Checked on the host, never
on `NODE_ENV`, which on this deployment reads "production" while pointed at a test system. Exit
code `2` on any classification mismatch, because a mismatch may mean VTpass changed a code — which
is the thing this script exists to notice.

## 7. Fixed on the way through

Two pre-existing bugs, both found by tests written for this work.

**All three `refundOnce` implementations could not recognise a prevented double refund.** Each
carried `err?.code === "23505" || /duplicate key|unique constraint/i.test(msg)` — and neither half
can ever match, because Drizzle wraps the driver error: `code` lives on `err.cause` and the
message is only `"Failed query: insert into …"`. `bills.ts` had worked this out years earlier, and
had a comment saying exactly why message matching fails, but the fix never reached the three
provider modules next to it. Consequences differed by caller: a reconciler logged the safety net
*working* as `"Error reconciling bill tx N"`, while `deliverBill` let it propagate —
`runProviderChain` deliberately does not catch — giving the customer a **500 for a top-up whose
money had already been returned**. Now one shared `refundGuard.ts`, with a source-level test that
no module keeps a private copy.

**The self-heal pass was unreachable in the steady state.** `if (!stale.length) return;` sat
*above* it, so the pass that re-issues a missing refund credit only ran when there also happened
to be a stuck `processing` bill. A safety net reachable only while something else is already
broken. (While confirming this: `psb-bills.ts` claimed its self-heal was "identical logic to
flutterwave-bills.ts" — that file has **no self-heal pass at all**. Comment corrected; the gap is
recorded rather than fixed blind, since Flutterwave is last-resort and an untested money-moving
pass belongs in its own change.)

Also: the `[Bills] chain` log moved from a module-load side effect to an explicit `logBillChain()`
called at boot. Reading a provider's `enabled` touches every provider module, and doing that
during initialisation made the result depend on which file the process imported first — a third
provider turned that latent fragility into a crash.


---

# Part 2 — callback, full product scope, and the SMS seam

## 8. The callback URL

Register this on the **VTpass dashboard** (Callback URL). It is a server endpoint — never a mobile
or frontend URL:

```
https://pulsepay.com.ng/api/webhooks/vtpass
```

`pulsepay.com.ng` serves the API and the web app from one Railway service (`docs/deployments.md`).
There is no working `api.pulsepay.com.ng` — it returns 000 and must not be used. Confirm reachability
before you register it:

```
curl https://pulsepay.com.ng/api/webhooks/vtpass/ping     →  {"ok":true,"provider":"vtpass"}
```

`GET /api/diag/vtpass` also prints the exact string to paste, derived from the deployment's own
`APP_URL` rather than from this document.

### Why it is safe despite having no authentication

VTpass publishes **no signature, no shared secret and no source IP range** for callbacks — their
integration notes cover only the URL, the method, the retry count (5) and the required
acknowledgement (`{"response":"success"}`). So this endpoint is an open POST, and the design assumes
exactly that:

1. a candidate `request_id` is extracted from the body;
2. it is validated against **our own** reference format, then looked up in **our own** ledger — a
   reference we did not mint and store resolves to nothing;
3. VTpass is requeried over the authenticated server-to-server API using our keys;
4. settlement runs through `settleVend` — **the same function the reconciler sweep calls**.

The worst a forged request can achieve is to make us requery a reference we already own, i.e. ask a
question we were going to ask anyway a few minutes early. It cannot credit, debit, refund or
complete anything, because it decides none of those things. `allowTerminalResolution` is `false` for
callbacks specifically so the sweep's age-based "give up and refund" policy is not reachable from an
unauthenticated request.

Registered **above** `/api/webhooks/:provider` in `routes.ts`, and deliberately **not** added to
`webhooks/registry.ts`: that generic route is the inbound **bank credit** pipeline, and a bill-vend
notification must never reach it. Both facts are test-enforced.

The callback is a latency improvement, not a correctness one — it changes *when* the authoritative
check happens, never *what* it concludes. The reconciler remains the authority.

## 9. Full product scope

| Product | Status | Notes |
|---|---|---|
| Airtime | ✅ | Service IDs defaulted (`mtn`, `airtel`, `glo`, `etisalat` for 9mobile) |
| Data | ✅ | Needs a product map: our `productId` has no relation to a VTpass `variation_code` |
| Electricity | ✅ | Meter type is the `variation_code`; amount is free-form and **mandatory**; prepaid token read from `purchased_code` |
| Cable (DStv/GOtv/Startimes) | ✅ | Bouquet resolved from **VTpass's own catalogue**, `subscription_type: "change"` |
| Broadband (Smile, Spectranet) | ✅ | Served through the existing **`data`** kind — no new `BillKind` |
| Education, insurance | ❌ | Outside PulsePay's product scope |

**Broadband needed no new bill kind.** `dataPlans.ts` already recorded that Smile fails today
because 9PSB VAS only sells MTN/Airtel/Glo/9mobile. VTpass sells `smile-direct` and `spectranet`, so
9PSB reports `unconfigured` for those networks and the chain falls through — which is what the chain
is for. Adding a fifth `BillKind` would have meant new control keys, permission flags, fraud scopes,
fee kinds, transaction types and screens in both clients.

**TV renewals stay with 9PSB.** A renewal is priced from VTpass's own `Renewal_Amount`, which can be
discounted below list at DStv's discretion and is only known after `merchant-verify`. That cannot be
reconciled against a debit computed from the primary provider's catalogue, so VTpass only serves
bouquet **changes**.

## 10. The catalogue is now provider-aware

`billerCatalogue.ts` is fed exclusively by 9PSB. That was fine while 9PSB was the only provider
serving electricity and cable; it is not fine once VTpass can, because the two publish different
biller identifiers, different package codes and their own prices for the same bouquet.

`billers/vtpassCatalogue.ts` reads VTpass's own `/api/service-variations`, caches per service with a
TTL, and is invalidated by VTpass's "variation codes update" callback. `verifyBillerCustomer` in
`bills.ts` now walks the chain **in the same order a vend would take** and lets the first provider
that can actually answer, answer — asking 9PSB about a meter VTpass is about to serve answers the
wrong question twice over.

### The price guard

The last line of defence, and what made these products safe to enable. PulsePay prices a bill
*before* the chain picks a provider, so the amount already debited came from the **primary**
provider's catalogue. Before vending, the package VTpass would actually sell is priced from VTpass
and compared against what the customer was charged. A mismatch beyond
`VTPASS_PRICE_TOLERANCE_NGN` (default ₦1) returns `unconfigured` — nothing is vended here and the
chain moves on.

Bouquets are matched **by price**, not by name: our key is `dstv:compact`, VTpass's code is
`dstv79`, and string-matching "compact" also matches "Compact Plus" — a ₦12,400 bouquet sold for
₦7,900. The admin map pins an exact code when a price is ambiguous.

## 11. SMS — the seam is in, the switch is not thrown

`sms.ts` was the Termii integration: a module-level `const TERMII_API_KEY`, an inline `fetch` to
`v3.api.termii.com`, and **seven other modules reading that env var directly** to decide things that
had nothing to do with Termii — whether phone verification could complete, whether the sandbox OTP
was armed, what readiness reported. "Change the SMS provider" was therefore not a configuration
change; it was an edit to the signup flow, the readiness report and the security telemetry.

That is now a provider seam modelled on `email/`:

```
sms/types.ts              the port (templates deliberately NOT on it)
sms/config.ts             getters, never module-load constants
sms/registry.ts           selection; an unresolvable name returns null, never a fallback
sms/phone.ts              masking + MSISDN normalisation, shared so two providers cannot diverge
sms/providers/TermiiProvider.ts
```

`smsDeliverable()` now asks the **capability**, and `sandboxPhoneCode()` and readiness both consult
it instead of a vendor variable. Switching provider is `SMS_PROVIDER=<name>`.

### VTpass SMS is NOT implemented, and that is deliberate

Two findings, and the second is the blocker:

1. **VTpass Messaging is a separate product from the bills API.** It authenticates with `X-Token`
   (public key) and `X-Secret` (secret key) obtained from a distinct **Messaging Dashboard** — not
   the `api-key`/`public-key`/`secret-key` triple the bills integration uses. So "use the same
   VTpass account/wallet, no separate SMS funding flow" may not be available; that needs confirming
   with VTpass.
2. **Their send endpoint and request body are not published.** Only the authentication page is.

Guessing an OTP transport is unusually dangerous here, and not for the obvious reason.
`sandboxPhoneCode()` disarms the fixed sandbox code the moment a provider reports `enabled`, and
phone verification is mandatory. So a provider that claims to be configured while its body shape is
wrong does not merely fail to send — **it also removes the fallback**, and nobody can sign up. A
delivery bug becomes a total signup outage at the one step a customer cannot work around.

So `vtpass` is registered as **announced, not supported**: `SMS_PROVIDER=vtpass` produces a specific,
actionable message rather than silently continuing on Termii. To finish it I need three facts from
your Messaging Dashboard — the send endpoint URL, the request body, and what a success response looks
like — or a link to its documentation.

**Termii is untouched and still the active provider**, which is your own instruction: remove it only
after VTpass SMS is implemented and proven in sandbox.


---

# Part 3 — verified against the real sandbox

Run on 2026-09-06 against `sandbox.vtpass.com` with live sandbox credentials. Every scenario in
§6 now passes, and three things were corrected as a result.

```
[0] Preflight
  credentials                        → accepted
  wallet balance                     → 1999711.00
[1] Catalogue (GET auth)
  mtn-data variations                → 37 plans
[2] Airtime scenarios (POST auth)
  success (08011111111)              → DELIVERED
  requery of the above               → DELIVERED
  duplicate (same request_id)        → INDETERMINATE (code 014)
  pending (201000000000)             → INDETERMINATE (000 / pending)
  unexpected (500000000000)          → INDETERMINATE (code 083)
  no response (400000000000)         → INDETERMINATE (code none)
  timeout (300000000000)             → INDETERMINATE (TIMEOUT)
  failed (random number)             → FAILED (016)
  requery of an unknown id           → INDETERMINATE (code 015)
[3] Data
  data success (08011111111)         → DELIVERED
```

The two that matter most are confirmed against the real API rather than a stub:

- **`code 000` with `status: pending` is not success.** The sandbox's pending number returns exactly
  that, and it classifies as INDETERMINATE.
- **`014 REQUEST ID ALREADY EXIST` is their own duplicate guard,** and it classifies as
  INDETERMINATE rather than as a failure. Refunding on it would have given away a delivered top-up.

## 12. Three corrections the run forced

### The sandbox deadline was too short — 15s against a 22.6s answer

A genuine `016 TRANSACTION FAILED` takes **22.6 seconds** to come back from their sandbox. It
arrives correctly and completely; it is simply slow. The 15-second sandbox deadline — inherited from
`psb-vas.ts`, whose reasoning is that a flaky test host *does not answer at all* — aborted it as a
timeout, so every failed vend was parked as `processing` for the reconciler instead of being refunded
on a verdict the provider had already given.

Never wrong, but it made the immediate-refund branch unreachable in sandbox, i.e. the one branch most
worth testing could not be tested. And 22.6s against a 30s production deadline is little headroom for
the same branch in live. Now 45s in sandbox, with `VTPASS_LIVE_TIMEOUT_MS` available if live turns out
to be as slow.

### A misdiagnosis, reverted

With the first (dead) key pair, `/api/balance` answered a bare `"Invalid Credentials."` string when
sent `public-key` and a `{"code":"087"}` envelope when sent `secret-key`. That was read as evidence
that the endpoint refused the public key at a middleware layer, and `walletBalance()` was changed to
send the secret key.

It was wrong. With a **valid** pair, the documented split holds exactly:

| | `public-key` | `secret-key` |
|---|---|---|
| `GET /api/balance` | ✅ authenticated | ❌ 087 |
| `POST /api/requery` | ❌ 087 | ✅ authenticated |

The differing shapes were noise from an invalid credential taking different paths, not a fact about
the endpoint. Reverted, and pinned by a test that records the lesson: **an API's auth rules cannot be
inferred from the error messages of broken credentials.** `scripts/src/vtpass-auth-check.ts` now
answers "which combination does this account accept?" in five seconds, read-only, so this cannot
happen again.

### `085` is documented but not enforced in sandbox

A `request_id` prefixed with **yesterday's** Lagos date was accepted and vended. So the stale-date
probe proves nothing there, and it spent float to do it — it is now a read-only observation.

**This does not weaken the adapter.** The write-ahead reference exists because a `request_id`
*embeds the minute it was minted* and therefore cannot be reconstructed from a ledger row later —
a property of the FORMAT, not of their validation. Whether they also reject a stale date is a second,
independent reason a recomputed id would fail. Losing it changes nothing.

## 13. Credential troubleshooting

The first key pair supplied was refused with `087 INVALID CREDENTIALS` on **every** header
combination and on **both** hosts, while `API AUTHENTICATION TYPE` was already set to `All`. A freshly
generated pair, used with the same api-key, worked immediately.

So the cause was the pair itself, not the account setting. Their note explains why: the public/secret
pair *"can be regenerated anytime"* and *"will not be shown again when this page is reloaded"* — so a
pair copied in an earlier sitting is dead the moment a new one is generated. **Generate and copy all
three keys in one sitting.**

```
VTPASS_API_KEY=… VTPASS_PUBLIC_KEY=PK_… VTPASS_SECRET_KEY=SK_… \
  pnpm --filter @workspace/scripts run vtpass:auth     # read-only matrix, 5 seconds
  pnpm --filter @workspace/scripts run vtpass:smoke    # full scenario suite
```

`vtpass:auth` never calls `/api/pay`, so it is safe against live. `vtpass:smoke` vends, and refuses
to run unless the host is a sandbox.

Re-running `vtpass:smoke` inside 30 seconds trips VTpass's own `019 LIKELY DUPLICATE` guard on the
fixed test numbers. That is reported as expected rather than as a mismatch — it means they refused to
charge us twice, which can never be a loss.

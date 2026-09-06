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
| `VTPASS_SANDBOX_TIMEOUT_MS` | no | Default `15000`; live uses `PAYMENT_REQUEST_TIMEOUT_MS` |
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

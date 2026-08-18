# Response code 02 — "Fee debit failed, please try again"

Prepared for 9PSB, who asked for the request payload in order to investigate.

Everything below is what PulsePay actually sends, read off the code that builds it
(`identityInitiate` in `src/psb-waas.ts`, called by `PsbAdapter.verifyBvn`). PII is
redacted; nothing is reconstructed from memory.

## The request

```
POST http://102.216.128.75:9090/waas/api/v1/identity/initiate
Authorization: Bearer <token from /waas/api/v1/authenticate>
Content-Type: application/json
```

```json
{
  "transactionRef": "PBk3xm9q2a",
  "bvn": "<11-digit BVN>",
  "phoneNo": "<customer mobile, 11 digits, e.g. 07034478568>",
  "type": "OTP"
}
```

Exactly four fields. Notes on each:

- `transactionRef` — ours, generated per attempt as `PB` + base36 timestamp. Unique
  per attempt; a retry after a code 02 sends a **new** ref.
- `bvn` — 11 digits, customer-supplied.
- `phoneNo` — the customer's mobile as entered in our app. We understand from your
  answer to our question 4 that the OTP goes to the phone tied to the BVN/NIN record
  rather than to this number; we send it because §identity lists it as required.
- `type` — `"OTP"`. We send `"FACIAL"` with an `image` only when a selfie is
  supplied; **the code 02 failures are all on the `OTP` path**, with no `image` key
  present.

No other keys are sent. `nin` is omitted on this path (BVN and NIN are mutually
exclusive in our caller, and one of the two is required).

## The response we get

```
HTTP 417
{ "responseCode": "02", "message": "Fee debit failed, please try again" }
```

## What makes us think it is not the payload

- **The same BVN succeeds seconds later** with an otherwise identical request — only
  `transactionRef` differs. A malformed or rejected field would fail consistently.
- It is **intermittent**, not reproducible on demand.
- Other identity failures come back distinguishably and consistently: `96` for an
  invalid BVN or a missing image on FACIAL, `41` for an invalid/expired OTP. Those
  behave like field-level rejections. `02` does not.

So we read `02` as a debit of the identity-lookup fee failing on your side, rather
than as a validation error. We would like confirmation of that, and of the two
questions below.

## What we would like confirmed

1. **Is `02` a fee/funding condition rather than a payload rejection?** Our own notes
   describe it in two different ways — "account opening fee not configured" and "fee
   debit failed" — and those imply different fixes. Which is it?
2. **How should the sandbox be funded or configured** so identity verification can be
   exercised without hitting this? This was our original question 6 and is still
   open; if a prefunded balance or a fee configuration on our test wallet is needed,
   we will arrange it.

## How we currently handle it

We classify `02` as a **retryable transient**, not a customer error: HTTP 503 with
"Our verification partner is briefly unavailable. Please try again in a moment.", and
the identity session is kept alive so the customer resumes rather than re-entering
their BVN. See `mapKycErrorToUserMessage` in `src/routes/routes.ts`.

If `02` turns out to be a funding/configuration condition rather than a transient,
that classification is wrong — a retry will never succeed — and we will change it to
surface the real cause instead of inviting an endless retry.

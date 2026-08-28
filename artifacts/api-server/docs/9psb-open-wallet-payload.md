# `open_wallet` — the exact payload we send, and a question about `gender`

Prepared for 9PSB, 29 August 2026, in answer to *"Please share your open wallet payload,
let's see what you passed."*

Everything below is taken from the code that builds the request
(`psb-waas.ts` → `openWallet`, `payment/adapters/PsbAdapter.ts`, `psb-format.ts`).

---

## The payload

`POST {PSB_BASE_URL}/waas/api/v1/open_wallet`
Headers: `Authorization: Bearer <token>`, `Content-Type: application/json`

```json
{
  "bvn": "22XXXXXXXXX",
  "dateOfBirth": "12/05/1990",
  "gender": 0,
  "lastName": "OBI",
  "otherNames": "ADA CHIOMA",
  "phoneNo": "08030000000",
  "transactionTrackingRef": "PPUG0GE65RUPMQUP5Q2Q",
  "placeOfBirth": "Lagos",
  "address": "12 Adeola Odeku Street, Victoria Island, Lagos",
  "email": "customer@example.com"
}
```

Identity values are masked here because they belong to a real customer; you hold the same
record against the BVN. Every **field name, JSON type and format** is exactly as we send
it.

### Field notes

| Field | Type | Format / source | Notes |
|---|---|---|---|
| `bvn` | string | 11 digits | Always present. We do not send `nationalIdentityNo` without `ninUserId`, per §3 |
| `dateOfBirth` | string | `dd/MM/yyyy` | Converted from our ISO storage at the provider boundary |
| **`gender`** | **number** | **`0` = Male, `1` = Female** | **Per §3. See the question below** |
| `lastName` | string | surname only | |
| `otherNames` | string | first + middle, space-separated | |
| `phoneNo` | string | 11 digits, leading `0` | |
| `transactionTrackingRef` | string | `PP` + our internal user id, uppercased | **Stable across retries** — deliberately the same value every time for a given customer, so a lost response cannot open a second wallet |
| `placeOfBirth` | string | free text, may be `""` | |
| `address` | string | free text, may be `""` | |
| `email` | string | | |

Optional fields (`nationalIdentityNo`, `ninUserId`, `nextOfKinName`,
`nextOfKinPhoneNo`) are omitted entirely rather than sent empty when we do not hold them.

---

## The question: is the integer `0` being read as "not supplied"?

You have confirmed `gender` is mandatory. We agree, and we do send it — as the integer
`0` for male and `1` for female, exactly as §3 documents.

Our concern is that **`0` may not survive your validation.** In JSON, `0` is a valid value
but it is *falsy* in most languages: a required-field check written as
`if (!request.gender)` or `if (request.gender == null || request.gender == 0)` treats the
integer zero as absent. If that is what happens on your side, then:

- **every FEMALE customer succeeds** (`gender: 1`), and
- **every MALE customer is rejected** with a message about gender being required.

That matches what we see. The failure is not universal — it affects a subset of customers
— and we had assumed the cause was a BVN record returning no gender. Sending `0` for male
would produce exactly the same symptom and the same error message.

There is supporting history on our side. Our earlier implementation sent `1` for male and
`2` for female. Both are non-zero, and **neither was ever rejected** — the wallets opened
(with the wrong gender recorded, which is why we corrected it). We then changed to the
documented `0`/`1`, and gender rejections began.

### What we are asking

1. Does your `open_wallet` validation accept the JSON integer `0` for `gender`?
2. If not, what should we send for a male customer — `1`/`2`, `"0"` as a string, `"M"`,
   `"Male"`, or something else?
3. Please confirm the exact JSON type: a **number** (`"gender": 0`) or a **string**
   (`"gender": "0"`).

We can test any value you name in sandbox within minutes and send you both envelopes.

---

## To reproduce on your side

A rejected attempt from our sandbox profile, if you would like to look it up:

- `transactionTrackingRef`: `<paste from the admin panel probe>`
- Gender sent: `<paste — e.g. 0 (JSON number)>`
- Your response: `<paste the envelope>`

We can produce a matched pair on request — the same payload with `gender: 1` and with
`gender: 0` — which would settle question 1 immediately.

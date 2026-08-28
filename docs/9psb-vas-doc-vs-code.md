# 9PSB VAS: API documentation vs our implementation

Source: "API DOCUMENTATION — VALUE ADDED SERVICES" (9PSB, public document,
developer Chibueze Nwajiobi), supplied by the owner. Reviewed against
`artifacts/api-server/src/psb-vas.ts` and `psb-bills.ts`.

Every claim below was checked against the live sandbox through the admin
diagnostics, not inferred from the document.

## Already correct

| Concern | Document | Our code |
| --- | --- | --- |
| Auth URL | `POST /identity/api/v1/authenticate` | identical — separate from the WAAS auth flow, as the doc requires |
| Auth body | `username` = API key, `password` = Secret key | identical |
| Topup | `GET /vas/api/v1/topup/network?phone=`, `POST …/topup/airtime`, `GET …/topup/dataPlans?phone=`, `POST …/topup/data`, `GET …/topup/status?transReference=` | all five identical |
| Bills | `GET …/billspayment/categories`, `…/billers/{categoryId}`, `…/fields/{billerId}`, `POST …/billspayment/validate`, `POST …/billspayment/pay`, `GET …/billspayment/status?transReference=` | all six identical |
| `transactionReference` | mandatory, **Length 18** | `billReference()` builds exactly 18 characters and throws if it ever doesn't |
| Response codes | `200` successful, `202` pending, `300` failed, `400/401/403/404/500` | treats 200 and 202 as success, everything else as failure |
| Response status values | lowercase `success` / `pending` / `failed` | never compared case-sensitively on this path |
| Networks | MTN, AIRTEL, GLO, 9MOBILE | `toPsbNetworkName` maps PulsePay's "T2" branding to `9MOBILE` |
| Debit account | `debitAccount` mandatory on both topup calls and on pay | required, trimmed on read, and its absence is reported before spend time |

## Verified live through the new diagnostics

```
GET  categories        → ELECTRICITY(1), BETTING & LOTTERY(2), EXAMS & RESULTS(3),
                         CABLE TV(4), INTERNET SERVICES(7)
GET  billers/1         → AEDC, EKEDC, IKEDC, IEDC, EEDC, PHED, JEDC, KEDC, KEDCO, BEDC, YEDC
GET  billers/4         → DSTV, GOTV, STARTIMES
GET  fields/BP-IKEJA   → customerId ("Enter Meter number"), amount, itemId (VT01 PREPAID / VT02 POSTPAID)
POST validate          → status "success", responseCode "200",
                         customerName "Ciroma Chukwuma Adekunle",
                         otherField "Address: 012 Fake Cresent…", amount "1000"
```

Using the document's own sandbox identifier for electricity (`12345678910`). So
the bills chain works against the live provider up to the point of payment — it
had never been verified before, because it was only reachable mid-transaction.

## Divergences — the document is wrong or incomplete, and the code is already right

### 1. `expiresIn` is milliseconds, not seconds

The doc says "Token expiry time in **seconds** (int)". The live response sends
`7200000` alongside a JWT whose own claims span exactly 7200 seconds. Taking the
doc literally and multiplying by 1000 would cache the token for ~83 days when it
lives two hours: VAS would work for two hours after each restart and then fail
with 401 until the next deploy. The code prefers the JWT's `exp` claim, which has
no unit ambiguity, and treats a value above 86400 as milliseconds.

### 2. Biller field and item shapes are looser than documented

The doc's tables imply every Field carries `isSelectData` and `items`, and every
Item carries `amount`. The live IKEDC response above shows neither: `customerId`
and `amount` arrive with no item machinery at all, and the items themselves
(`VT01 PREPAID`, `VT02 POSTPAID`) have no `amount`, because the price is entered
by the customer. The code models all three as optional — declaring them required
would have TypeScript vouching for values that are `undefined` at runtime.

### 3. Validation can return an authoritative amount

The doc's validate response table lists only `customerName` and `otherField`.
Live, IKEDC also returned `amount: "1000"`. The code prefers the biller's own
figure when present, so we never pay an amount the biller did not agree to.

### 4. No identity or BVN endpoints anywhere

This document covers only topup and bills. Combined with the WAAS Postman
collection, which does not contain them either, `identity/initiate` and
`identity/verify-otp` — the endpoints the **entire KYC gate depends on** — are
absent from both documents 9PSB has supplied, while working in production.
Confirming their support status is the single most important provider question
open. See `docs/9psb-bvn-verification-audit.md`.

Note that the `/identity/` prefix in the VAS auth URL is 9PSB's auth service, not
identity verification. Unrelated.

## Recorded for reuse

Sandbox test customer identifiers from the document:

| Category | customerId |
| --- | --- |
| Electricity | `12345678910` |
| Betting | `34382` |
| Cable TV | `7032691481` |

## Still outstanding

The document closes with "Sample requests and response can be found in provided
POSTMAN collection". That VAS collection has not been supplied. Code comments in
`psb-vas.ts` cite real responses from it, so it existed at some point — worth
retrieving, since it is the only place the remaining response examples live.

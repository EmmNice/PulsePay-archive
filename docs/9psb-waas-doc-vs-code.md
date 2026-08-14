# 9PSB WAAS: Postman collection vs our implementation

Source: `docs/provider-specs/9psb-waas-postman-collection.json` — the collection
supplied by the owner, `info.name` **"WALLET AS A SERVICE"**,
`_postman_id 28f3836a-bcb6-4d00-a4ee-9e7287b8cd81`, 30 requests (24 WALLET, 6 QR).

Reviewed against `artifacts/api-server/src/psb-waas.ts`, `psb-format.ts` and
`payment/adapters/PsbAdapter.ts`. Behaviour was verified live before drawing any
conclusion, so nothing here rests on the document alone.

## Already correct — no change needed

| Concern | Collection | Our code |
| --- | --- | --- |
| Base URL | `baseUrl = http://102.216.128.75:9090/waas` | `PSB_BASE_URL` without `/waas`, and `/waas` prefixed in `waasRequest` and `getToken` — resolves identically |
| Auth | `POST {{baseUrl}}/api/v1/authenticate`, body `username`, `password`, `clientId`, `clientSecret` | identical |
| Auth style | `Bearer {{bearerToken}}` | `Authorization: Bearer <token>`, cached until expiry |
| Headers | `Content-Type: application/json`, `Accept: application/json` | identical |
| Date of birth | `"29/04/1995"` — `dd/MM/yyyy` | `toPsbDateOfBirth` converts ISO to `dd/MM/yyyy` and is idempotent |
| Gender | `1` — numeric | `toPsbGender` emits the numeric code |
| `open_wallet` fields | `bvn, dateOfBirth, gender, lastName, otherNames, phoneNo, transactionTrackingRef, placeOfBirth, address, nationalIdentityNo, ninUserId, nextOfKinPhoneNo, nextOfKinName, email` | same names, same shape |
| NIN pairing | `nationalIdentityNo` shown together with `ninUserId` | we drop a NIN supplied without its `ninUserId` rather than let the call fail |
| `get_wallet` | `POST /api/v1/get_wallet`, body `{ "bvn": "…" }` | identical — this is what duplicate-wallet adoption uses |
| `wallet_upgrade_file_upload` | served at the **root**, `POST /wallet_upgrade_file_upload`, no `/api/v1` | our code special-cases exactly this |
| `wallet_other_banks` | `POST /api/v1/wallet_other_banks`, same base URL | same, and the old separate `PSB_BASE_URL2` is gone |
| Endpoint paths | `open_wallet`, `debit/transfer`, `credit/transfer`, `other_banks_enquiry`, `wallet_requery`, `wallet_enquiry`, `wallet_status`, `get_wallet`, `wallet_transactions`, `wallet_upgrade`, `walletUpgrade-tier3-base64`, `walletUpgrade-tier3-multipart`, `upgrade_status`, `notification_requery`, `get_request_status`, `get_banks`, `change_wallet_status` | every one we call matches character for character |
| `wallet_upgrade` body | documents are **flat top-level fields**, not nested | we flatten them at the adapter boundary |

## Differences

### 1. The identity endpoints are not in this collection

`/api/v1/identity/initiate` and `/api/v1/identity/verify-otp` — the entire BVN
verification path — appear nowhere in it. The only identity-adjacent things
present are the `nationalIdentityNo` / `ninUserId` fields on wallet creation.

They are nevertheless **real and working**, confirmed live in sandbox:

```
POST /waas/api/v1/identity/initiate   → 200 {"status":"PENDING","responseCode":"01",
    "message":"OTP sent to phone number registered on BVN record…",
    "data":{"maskedPhone":"0704*****80","transactionRef":"<our ref>"}}
POST /waas/api/v1/identity/verify-otp → 200 {"status":"SUCCESS","responseCode":"00",
    "message":"OTP verified successfully. Proceed to wallet creation.", …}
```

So this is a documentation gap, not a code defect, and the code was left alone.
Worth asking 9PSB which document is authoritative for identity, and whether these
endpoints are contractually supported — an undocumented endpoint can change
without notice, and the whole KYC gate depends on it.

### 2. Response codes seen live that no table we hold explains

| Code | HTTP | Message | Where |
| --- | --- | --- | --- |
| `41` | 400 | `Invalid or expired OTP. Please try again.` | verify-otp, wrong code — **session survives** |
| `41` | 400 | `OTP session not found or expired. Please restart verification.` | verify-otp, session gone |
| `02` | 417 | `Fee debit failed, please try again (Failure persisting transaction)` | initiate, intermittent |
| `96` | 400 | `Duplicate transaction reference. Check status for previous call.` | initiate with a reused ref |
| `96` | 202 | `Possible Duplicate Request` | open_wallet for a BVN that already has a wallet |
| `96` | 400 | `Request Failed` + nested `Kindly input valid ID type` | wallet_upgrade |

One code carrying two different meanings (41) is what caused the outage this
review began with. See `docs/9psb-bvn-verification-audit.md`.

### 3. `wallet_upgrade` has fields we never send

The collection lists `channelType` and `approvalStatus`, both `<string>`
placeholders with no documented vocabulary. We omit them.

### 4. `idType` has no documented vocabulary

The collection shows `"idType": "<string>"` with no enum and no example value,
and the provider rejects everything tried: `NIN`, `National ID`, `NATIONAL_ID`,
`nin`, `NIN Slip`, `Voters Card`, `International Passport`, `Drivers License`.
Each returns `Kindly input valid ID type`. A numeric `1` gets past that check and
fails later with no diagnostic at all.

**This blocks Tier 2 and needs 9PSB to state the accepted values.**

### 5. Documented endpoints we do not implement

`open_corporate_account`, `open_corporate_account_file_upload`,
`get_account_number`, and the six QR endpoints (`qr/merchant`, `qr/fixed`,
`qr/dynamic`, `qr/properties`, `qr/bulk-merchants`, `qr/bulk-fixed`). None are
required by any current PulsePay feature. Listed so the gap is a decision rather
than an oversight — QR payments in particular are a product opportunity sitting
unused in a provider we already pay for.

## Caveat on the collection's examples

Most saved responses are schema stubs generated from an API spec
(`"responseCode": "<string>"`, `fieldErrors: { "eiusmode73": "<string>" }`), not
real captures. Two are genuine — `wallet_upgrade_file_upload` SUCCESS and the
`get_wallet` shapes. Treat the request bodies as authoritative and the response
examples as indicative; the live envelopes recorded in
`/api/admin/diag/provider-errors` are better evidence.

## Outstanding: VAS collection

The owner is sending the VAS/identity collection separately. Open questions it
may settle: whether identity/initiate and verify-otp are documented there, the
`idType` vocabulary, and whether the identity fee that fails with code 02 is
configurable.

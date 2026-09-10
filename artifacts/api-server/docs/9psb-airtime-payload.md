# Airtime top-up — the exact payload we send, with reproducible cURL

Prepared for 9PSB, 3 September 2026, in answer to *"Send us your airtime payload."*

Everything below is taken from the code that builds the request
(`psb-vas.ts` → `authenticate` / `purchaseAirtime`, and `psb-bills.ts` →
`billReference` / `deliverBill`). Every **field name, JSON type and format** is exactly
as we send it in production.

---

## 1. Authenticate (VAS credential set)

VAS uses an **API key + Secret key** pair against the identity endpoint — this is a
separate credential set from the WAAS `clientId/clientSecret` flow.

```
POST {baseUrl}/identity/api/v1/authenticate
Content-Type: application/json

{ "username": "<PSB_VAS_API_KEY>", "password": "<PSB_VAS_SECRET_KEY>" }
```

We read the token from `data.accessToken` and send it as `Authorization: Bearer <token>`
on every subsequent call.

---

## 2. Airtime vend — the payload

```
POST {baseUrl}/vas/api/v1/topup/airtime
Headers: Authorization: Bearer <accessToken>, Content-Type: application/json
```

```json
{
  "phoneNumber": "08012345678",
  "network": "MTN",
  "amount": "100",
  "debitAccount": "1100011303",
  "transactionReference": "9PA000000000012345"
}
```

### Field notes

| Field | Type | Format / source | Notes |
|---|---|---|---|
| `phoneNumber` | string | 11 digits | The recipient MSISDN |
| `network` | string | `MTN` \| `AIRTEL` \| `GLO` \| `9MOBILE` | Our UI's "T2" is mapped to `9MOBILE` before the call |
| `amount` | **string** | whole naira | Sent as a string, not a number (e.g. `"100"`) |
| `debitAccount` | string | our configured VAS debit account | `PSB_VAS_DEBIT_ACCOUNT` — `1100011303` on sandbox |
| `transactionReference` | string | **exactly 18 chars** | `9P` + kind letter (`A` airtime, `D` data) + zero-padded transaction id. Doc marks this mandatory, Length 18, so we produce exactly 18 |

---

## 3. Status query we use afterward

```
GET {baseUrl}/vas/api/v1/topup/status?transReference=9PA000000000012345
Headers: Authorization: Bearer <accessToken>
```

We read the outcome from `data.transactionStatus`.

---

## 4. Reproducible cURL

Sandbox base URL is `http://102.216.128.75:9090`; swap in the live VAS host for
production. Fill in the two credentials and, if different from sandbox, the debit
account.

```bash
# ── 0. Configuration ───────────────────────────────────────────────────────────
BASE_URL="http://102.216.128.75:9090"
VAS_API_KEY="<PSB_VAS_API_KEY>"
VAS_SECRET_KEY="<PSB_VAS_SECRET_KEY>"
DEBIT_ACCOUNT="1100011303"
PHONE="08012345678"
NETWORK="MTN"                 # MTN | AIRTEL | GLO | 9MOBILE
AMOUNT="100"                  # string, whole naira
REF="9PA000000000012345"      # exactly 18 chars

# ── 1. Authenticate → capture the access token ──────────────────────────────────
TOKEN=$(curl -s -X POST "$BASE_URL/identity/api/v1/authenticate" \
  -H "Content-Type: application/json" \
  -d "{\"username\":\"$VAS_API_KEY\",\"password\":\"$VAS_SECRET_KEY\"}" \
  | sed -n 's/.*"accessToken":"\([^"]*\)".*/\1/p')

echo "Token: ${TOKEN:0:24}..."

# ── 2. Airtime vend ─────────────────────────────────────────────────────────────
curl -s -X POST "$BASE_URL/vas/api/v1/topup/airtime" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d "{
    \"phoneNumber\": \"$PHONE\",
    \"network\": \"$NETWORK\",
    \"amount\": \"$AMOUNT\",
    \"debitAccount\": \"$DEBIT_ACCOUNT\",
    \"transactionReference\": \"$REF\"
  }"
echo

# ── 3. Status ────────────────────────────────────────────────────────────────────
curl -s "$BASE_URL/vas/api/v1/topup/status?transReference=$REF" \
  -H "Authorization: Bearer $TOKEN"
echo
```

> The token extraction in step 1 uses `sed` to avoid a `jq` dependency. If you have `jq`,
> `TOKEN=$(... | jq -r '.data.accessToken')` is cleaner.

---

## 5. What we observe on sandbox, and our questions

On the **sandbox**, a well-formed airtime vend (valid debit account, valid MSISDN, an
18-character reference) returns:

```
HTTP 200
{ "status": "404", "responseCode": "300", ... }
```

Per the VAS response-code table (`200` success, `202` pending, `300` failed) we read
`responseCode: "300"` as **FAILED** and refund the customer. The topup **status**
endpoint then returns `"404"` for that reference. So on sandbox we never obtain a
successful airtime delivery.

**Questions for 9PSB:**

1. Is the payload above correct and complete for our VAS profile — any field missing,
   renamed, or of the wrong type (e.g. is `amount` expected as a number rather than a
   string)?
2. Is `debitAccount` `1100011303` the correct account for VAS top-ups on our profile, and
   is it funded on sandbox?
3. Should the sandbox ever return a successful (`responseCode` `200`) airtime vend, or is
   `300` / status `404` the expected sandbox behaviour? If the latter, please confirm the
   production endpoint on which we can validate an actual delivery.

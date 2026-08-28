# 9PSB — open integration questions

Questions we need 9PSB to answer, and where each one bites in this codebase. Record
the answers here as they come in, so the next person does not have to re-derive them
from provider behaviour.

The `docs/9psb-waas.postman.json` collection is the contract we were given. Several of
its success examples are empty placeholders (`{}`), which is the direct cause of
question 1.

---

## BLOCKING

### 1. `other_banks_enquiry` — where is the account name in the success response?

**Endpoint:** `POST {PSB_BASE_URL}/waas/api/v1/other_banks_enquiry`

**What we send** (`psb-waas.ts` → `verifyOtherBankAccount`):

```json
{ "customer": { "account": { "bank": "<bankCode>", "number": "<10 digits>" } } }
```

**What we observe:** HTTP 200, envelope `status: "success"` / `responseCode: "00"`, but
we cannot locate the account name inside `data`.

**Why we cannot resolve it from the docs:** the Postman collection's only 200 example
for this endpoint is `{}`.

**Ask:** one real, complete success response body, with the exact JSON path to the
account name.

Our working assumption is `data.customer.account.name`, because `wallet_other_banks`
*accepts* the beneficiary name at `customer.account.name` — so the enquiry probably
mirrors it. `extractAccountName` currently tries that path plus ~10 variants and logs
the payload's key structure (values stripped) when none match.

**Impact:** the recipient's name never appears on the transfer screen. Customers are
asked to authorise a transfer to an account nobody has confirmed, which is the one
thing a name enquiry exists to prevent.

**Answer:**
> _(record here)_

---

### 2. Which bank code belongs in `customer.account.bank`?

`get_banks` returns both `bankCode` and `nibssBankCode` per institution
(`psb-waas.ts` → `getBanks` keeps both; the transfer layer currently forwards
`bankCode`).

**Ask:** for `other_banks_enquiry` and `wallet_other_banks`, is `customer.account.bank`
the 9PSB `bankCode`, or the `nibssBankCode`? If it differs by institution, say which
field is authoritative.

Concrete case: **Paycom (OPay)**. Please give the exact value you expect for that one.

**Impact:** if the wrong code is being sent, name enquiry fails for some institutions
and disbursement would fail the same way — silently, since both return a generic
provider error.

**Answer:**
> _(record here)_

---

### 3. Production enablement for transfers to other banks

Confirmed with 9PSB on 2026-08-04: the sandbox can only simulate transfers within
9PSB (bank code `120001`). Transfers to other Nigerian banks work only in production.

**Ask:**
1. The production base URL (we hold it in `PSB_BASE_URL`; it must stop at the host —
   our paths already add `/waas/api/v1/...`, and the `{{baseUrl}}` in your Postman
   collection already includes `/waas`, which would double the segment).
2. The IP addresses you need whitelisted, and confirmation once done.
3. Confirmation that `other_banks_enquiry` and `wallet_other_banks` are enabled for
   our production profile.

**Impact:** external transfers cannot be verified end to end before go-live.

**Answer:**
> _(record here)_

---

## ALSO NEEDED

### 4. VAS credentials — airtime, data, electricity, cable

This is a separate credential set from WAAS: an API key + secret against
`/identity/api/v1/authenticate`, not the WAAS `clientId`/`clientSecret` flow.

**Ask:** `PSB_VAS_API_KEY`, `PSB_VAS_SECRET_KEY`, the designated debit account for
vending, and whether the VAS base URL differs from `PSB_BASE_URL`.

Note the failure mode we already guard for: VAS keys can authenticate successfully and
then every purchase fails at vend time if the debit account is not configured, so we
check it separately in `/api/diag/readiness`.

**Answer:**
> _(record here)_

---

### 5. Inbound credit callbacks

**Ask:** confirm the callback URL is registered against our profile, and confirm the
Basic-auth credentials (we hold them as `PSB_WEBHOOK_USERNAME` /
`PSB_WEBHOOK_PASSWORD`). A sample callback payload for a successful inbound credit
would also help.

**Impact:** without working callbacks, money sent to a customer's account number is
never credited to their wallet — the callback is rejected and the customer sees
nothing.

**Answer:**
> _(record here)_

---

### 6. `open_wallet` — gender

`provisionPsbWallet` throws `GENDER_REQUIRED` because `open_wallet` rejects the call
without one, and the BVN record does not always carry it.

**Ask:** is gender mandatory? What are the accepted values (`M`/`F`, `male`/`female`,
other)? And what should we send when your BVN record returns none?

**Impact:** a customer passes identity verification and then has no account number,
because provisioning fails after the fact. This is our single most common
provisioning failure.

**Answer:**
> _(record here)_

---

## Answered previously — kept for reference

- **`wallet_other_banks` base URL** — same host as every other WAAS endpoint
  (`PSB_BASE_URL`). There is no second base URL. _Confirmed 2026-08-04._
- **Is the `open_wallet` account number NIBSS/NIP-routable?** Yes. _Confirmed
  2026-08-04._
- **Sandbox transfer scope** — 9PSB-to-9PSB only, bank code `120001`. _Confirmed
  2026-08-04._

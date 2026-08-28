# 9PSB — open integration questions

Questions we need 9PSB to answer, and where each one bites in this codebase. Record
the answers here as they come in, so the next person does not have to re-derive them
from provider behaviour.

The `docs/9psb-waas.postman.json` collection is the contract we were given. Several of
its success examples are empty placeholders (`{}`), which is the direct cause of
question 1.

---

## Answers received 2026-08-29

| # | Question | 9PSB's answer | Status |
|---|---|---|---|
| 1 | Where is the name in `other_banks_enquiry`? | "This will be looked into" | **STILL OPEN** — but no longer blocking, see below |
| 2 | `bankCode` or `nibssBankCode`? | "120001 only 9PSB — 9PSB test account is available on sandbox, other Bank is on production" | **Partially answered.** Confirms sandbox scope; does not resolve which field to send for a non-9PSB bank |
| 3 | Sandbox limited to 9PSB-to-9PSB? | "This is still accurate" | **Answered** |
| 4 | VAS credentials | Confirm whether we already hold VAS test credentials; if not, send an email address and they will generate them (cc IsmailYusuf) | **Action on us** |
| 5 | `open_wallet` gender | "Kindly share the payload and response body" → then **"0 = male, 1 = female"** and the sandbox returned `"Gender can not be null"` | **CLOSED — and the cause was ours.** See below |
| 6 | Inbound credit callbacks | Send webhook URL + Basic auth username + strong password **privately to JanetKalu**. They also gave the exact ack body they expect | **Answered** |
| 7 | Go-live | Guided after webhook testing. **Maximum 3 production IP addresses** may be whitelisted | **Answered enough to plan** |
| — | Dedicated NUBAN per customer? | **"Yes 9psb has dedicated Nuban per customer"** | **Answered — see below** |

### Two consequences worth recording

**Dedicated NUBAN per customer is confirmed.** This was the open question at the end of
`docs/security/2026-08-28-account-number-uniqueness.md`, and it settles it: the unique
index on `virtual_accounts (account_number) WHERE is_active` is the correct constraint,
not merely a defensive one. 9PSB does not issue the shared *collection* accounts that
the retired Monnify integration did, so one active number genuinely does mean one
customer, and any duplicate is a fault rather than a legitimate provider model.

**Question 1 is no longer blocking sandbox testing.** Their answers to 2 and 3 together
mean the only institution reachable in sandbox is 9PSB itself — and 9PSB's own NUBANs
should never have been going through an inter-bank enquiry. `wallet_enquiry` is the
direct endpoint for them, takes a bare `accountNo` with no bank field, and its success
response IS documented with the name at `data.name`. `psb-waas.resolveBankAccountName`
now routes bank code `120001` there and everything else to `other_banks_enquiry`, so
beneficiary-name confirmation is testable today. Question 1 still has to be answered
before we can confirm transfers to other banks in production.

### Question 5 is closed, and the fault was ours

Two answers arrived. Their sandbox returned, verbatim:

```json
{ "status": "FAILED", "message": "Gender can not be null",
  "data": { "creationMessage": "Gender can not be null" } }
```

and they then confirmed the codes: **`0` = male, `1` = female** — matching §3 and matching
what `toPsbGender` already emits. So there was never anything wrong with the value we send.

**A hypothesis that turned out to be wrong, recorded so nobody re-runs it.** We suspected
9PSB's validation might treat the integer `0` as a missing field — it is a valid JSON value
but falsy in most languages, which would have rejected every male customer while females
succeeded. The rejection message reading "can not be **null**" was the first evidence
against it (a null check passes `0`), and their confirmation that `0` is the male code
settled it. The diagnostic built to test this
(`POST /api/admin/diag/psb/open-wallet-gender-probe`) is still useful for any future
"which values do you accept" question, but this particular concern is closed.

**The real cause was our own form.** Both clients asked for gender *optionally* — web
labelled it `(optional)`, mobile offered "Prefer not to say" — because the value is
normally present on the verified BVN record. When it was not, `toPsbGender` correctly
refused to guess, provisioning threw `GENDER_REQUIRED`, and the customer was left verified
with no account number. 9PSB never saw those requests. Fixed by making the field required
at BVN verification (`kyc-gender-required.test.ts`), and the mapping is now pinned by
`psb-gender-mapping.test.ts` — it had none, despite having been inverted in production
once before.

The expected webhook ack body, quoted verbatim from their reply:

```json
{ "success": true, "status": "success", "code": "00", "message": "Acknowledged" }
```

`PsbInboundWebhook.ack()` already returns exactly this, lowercase `status` included.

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

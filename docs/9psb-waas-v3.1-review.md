# 9PSB WaaS v3.1 — review against our implementation

Document: *API Documentation — Wallet As A Service (WaaS)*, version 3.1, updated
22/07/2026. Reviewed field by field against `psb-waas.ts`, `PsbAdapter.ts` and
`webhooks/PsbInboundWebhook.ts`.

## The headline: the Tier 2 blocker is resolved

`idType` is a **numeric code**, not a label (§6a):

| Value | Meaning |
| --- | --- |
| `1` | National ID (NIN) — 9PSB's recommended type |
| `2` | Driver's Licence |
| `3` | Voter's Card |
| `4` | International Passport |

Tier 2 upgrades had been failing with no usable reason. The adapter passed
`documents.idType` straight through with no validation, so the value was whatever
the caller sent — and every plausible label (`NIN`, `NATIONAL_ID`, `National ID`,
`NIN Slip`) is invalid. 9PSB answers an unexpected parameter with code 96
("Invalid Operation – mostly when invalid parameters are supplied"), which does not
name the field, so the failure was indistinguishable from a dozen other causes.

Now validated locally, defaulting to `1`, with the allowed set in the error message.
Pinned by `payment/__tests__/psb-tier-upgrade.test.ts`.

## Other discrepancies found and fixed

**`idCardBack` was missing from our required list.** §6a marks it Mandatory for the
JSON endpoint; it is Optional only on the multipart variant §6b. A request could
pass our own validation and then be rejected by the provider.

**`idExpiryDate` is "Mandatory, Optional for NIN".** We treated it as always
optional, which guarantees rejection for types 2/3/4. Now conditional on `idType`.

**Webhook retries are 10, not 5** (§9). Four comments and — more importantly — the
requeue threshold in the cron said 5, so we reported inbound events as
unrecoverable while 9PSB was still retrying them.

## Discrepancies recorded, not changed

**Code 41 is undocumented.** Our `identityVerifyOtp` special-cases it, and it
appears in **neither** response-code table: not debit/credit (00, 42, 51, 93, 94,
95, 96, 97, 99) nor wallet-to-other-banks. Our handling is derived from observed
sandbox behaviour. **Ask 9PSB to document 41.**

**Newly documented: code 42** = "Duplicate transaction reference. Check status for
previous call" (debit/credit), with equivalents 26 "Duplicate Record" and 94
"Duplicate Transaction" on transfers. Note the instruction is *check status*, not
*treat as failed* — a duplicate reference means the first call may have succeeded.

**`channelType` is not in the §6a field list.** We send `channelType: "WAAS"` on
wallet upgrades. It is our own invention. Since unexpected parameters draw code 96,
this is a candidate cause of upgrade rejections and should be tested with and
without it in sandbox. Left in place because removing it changes live behaviour.

**The response envelope contradicts observed behaviour.** §3A/§3B describe `message`
as the primary field carrying `PENDING | SUCCESS | FAILED`, and `status` merely as
"Response message". The sandbox does the opposite: `{ status: "PENDING",
responseCode: "01" }`. Our code reads `status`, matching reality. Worth reading both
fields defensively in case 9PSB aligns the API to the document.

**Their own inconsistency:** the corporate director/signatory `identificationType`
enum is listed as `CEPARC` in the field table but the sample payload sends `CERPAC`.
CERPAC is the real acronym. Confirm before implementing corporate accounts.

## Correction to an earlier finding

I previously recorded that the SHORT and LONG inflow webhook formats key on
different fields (`nipsessionid` vs `transaction.externalreference`) and could
therefore double-credit. §14 settles that these are **the same logical value** —
"For Long Format, equivalent value is externalReference" — and §9a says a client
opts for *one* preferred format. Our parser already normalises both to the same
`providerRef`, so the mutex holds. The risk is lower than I reported.

## New capability, not yet implemented

**Wallet opening is now three steps** (§3), and a wallet can only be created while
an identity verification is "still within its valid window":

1. `POST /identity/initiate` — `type` is `OTP` or `FACIAL`; FACIAL needs a base64
   `image` up to 5 MB and, on success, **skips OTP validation entirely**
2. `POST /identity/verify-otp` — OTP valid for 10 minutes, sandbox default `123456`
3. `POST /open_wallet`

Our flow already follows this order. **The validity window is the most likely real
cause of the code-41 saga** and is worth targeted testing: verify what happens when
`open_wallet` is called after the window lapses.

Also new and unimplemented:

- **Facial verification** as an alternative to OTP. Removes an SMS dependency
  entirely, which matters given `TERMII_API_KEY` is unset and all SMS is skipped.
- **`ninUserId`** on `open_wallet` — retrievable from the NIMC app or `*346*2*NIN#`.
  With NIN + `ninUserId`, **BVN becomes optional**, so a customer without a BVN can
  be onboarded.
- **Corporate accounts** (§17): `/corporates/submit`, `/corporates/status?tin=`,
  `/corporates/update`. Multipart, and heavy on documents.
- **NQR code integration**: merchant registration, fixed and dynamic QR codes
  (dynamic expire after 25 minutes), bulk creation, and code-property lookup.
- **`?event=reversal`** is now formally documented (§9c). We already handle it.

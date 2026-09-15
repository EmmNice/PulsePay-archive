# Tier 2 upgrade — wallet numbers for 9PSB

Prepared in response to 9PSB asking us to share the wallet numbers for the Tier 2 upgrades.

Everything below was read from 9PSB's own WaaS API against `PSB_BASE_URL` using our production
`PSB_WAAS_*` credentials. It is a read-only observation, not our internal bookkeeping.

## The five wallets with a submitted Tier 2 request

All five return `Pending` from `POST /waas/api/v1/upgrade_status` and all five still return
`tier: 1` from `POST /waas/api/v1/wallet_enquiry`.

| Wallet | Account name | Who | Our KYC tier |
| --- | --- | --- | --- |
| 1100090640 | PULSEPAY/BASE FAN | live customer | 3 (approved) |
| 1100095030 | PULSEPAY/LORD XALLY | live customer | 2 (pending review) |
| 1100091427 | PULSEPAY/ROSS ALEX | test signup | 2 |
| 1100090592 | PULSEPAY/OKEKE ADA | our QA account | 1 |
| 1100090602 | PULSEPAY/NWOSU CHIDI | our QA account | 1 |

The earliest of these (`1100090592`) was submitted on 25 August and is still `Pending`.

## The three endpoints contradict each other

For every one of the five wallets, on the same access token, seconds apart:

- `POST /waas/api/v1/wallet_upgrade` returned `SUCCESS` — "Wallet Upgrade request Submitted!",
  data.message "Your request is now under review".
- `POST /waas/api/v1/upgrade_status` returns HTTP 200 `SUCCESS`, `data.message: "Pending"`,
  `data.status: "Successful"`.
- `POST /waas/api/v1/get_request_status` returns HTTP 400 `FAILED`,
  `data.message: "No Request Exists with this AccountNumber"`.
- `POST /waas/api/v1/wallet_enquiry` returns the wallet as `Active` on `tier: 1`.

So one endpoint says the request is pending, another says no request exists at all. Both cannot be
true. This is the core of what we need 9PSB to resolve.

## Wallets with no upgrade submitted

`upgrade_status` returns "No record found" for these nine. That is expected — we have not submitted
an upgrade for them. Listed only so 9PSB can confirm the set of wallets belonging to us:

1100090619, 1100090626, 1100090671, 1100090688, 1100090695, 1100090705, 1100090712, 1100091434,
1100091441.

Two other account numbers in our system (`1003224691`, `9098115792`) are legacy non-9PSB accounts
and are deliberately excluded — 9PSB correctly rejects them as invalid.

## Webhook

We have never received a single `account_upgrade` webhook, for any wallet, at any point. Our
webhook endpoint is live and is receiving other 9PSB event types normally, so the transport works.

> **⚠ WITHDRAWN, 2026-09-15.** The first sentence was not supported by the evidence behind it. Our
> pre-authentication receipt row was only written for payloads carrying an inflow reference field,
> and an upgrade body carries none — so a rejected upgrade delivery left nothing in `webhook_logs`,
> and "no rows" could not distinguish "never called" from "called and refused". The second sentence
> still holds and is the more useful half: other 9PSB event types are logged normally, so the
> transport and the credential work for those. Fixed, with the three other faults found alongside
> it, in `src/webhooks/handleInboundWebhook.ts`, `src/webhooks/PsbInboundWebhook.ts` and
> `src/security.ts`; see `docs/9psb-tier2-measured-2026-09-13.md` §4.

## What we are asking for

1. On 9PSB's side, what is the actual state of the five requests above? Are they queued for review,
   or were they never persisted?
2. Why does `get_request_status` deny a request that `upgrade_status` reports as `Pending`?
3. Is there a manual/ops step required after `wallet_upgrade` returns SUCCESS that we are missing?
4. Should we expect an `account_upgrade` webhook on approval, and if so was one ever emitted for
   `1100090592`?
5. If any of the five submissions were rejected, where is the rejection reason exposed? None of the
   four endpoints above returns one.

Our request payload was shared previously and is recorded in `9psb-reply-2026-09-14.md`. It has not
changed. Every mandatory field including `nin` is populated, `channelType` is `WAAS`, `tier` is
`"2"`, and the base64 documents are well under the 100,000 character limit with no data URI prefix.

## Separate request on the same wallet: a name amendment

`1100090640` also needs its account name amended, and this is unrelated to the tier upgrade.

The customer registered as "Fan Base", later submitted a change-of-name request, and we approved
it. Our records now hold the corrected name. `wallet_enquiry` still returns
`PULSEPAY/BASE FAN`, so every payer who runs a name enquiry before sending money to that account is
shown the name the customer no longer uses.

There is no rename call in the WaaS surface, so we cannot correct this ourselves — hence the
questions:

1. What is the procedure for a legal name amendment on an existing wallet? We hold a NIN slip for
   this customer; confirm whether a signed authorisation letter is also required and who to send
   both to.
2. Is there any API for this, or is it always a manual request?
3. Once amended, is a webhook emitted, or do we detect it by polling `wallet_enquiry`?

For our part we have stopped approving a name change until `wallet_enquiry` confirms the amendment
has been made, so this cannot recur — our records can no longer move ahead of yours.

# 9PSB — findings and follow-ups, 2026-09-15

Written after a live, read-only reconciliation against 9PSB's production API using our own
credentials. Two things were confirmed, two customers were reconciled, and three items need 9PSB.

## 1. 9PSB DID complete the tier-2 upgrades — we were rejecting the news

A live read on 2026-09-15 of the two wallets with submitted upgrades:

| Wallet | `upgrade_status` `data.message` | `wallet_enquiry` tier |
| --- | --- | --- |
| 1100090640 | **Completed** | **2** |
| 1100095030 | **Completed** | **2** |

On 2026-09-14 both read `Pending` / tier `1`. So 9PSB completed them between then and now, exactly
as they told us. **The reason our records never updated is the webhook auth rejection** (§3 below):
the `account_upgrade` "Completed" callback could not authenticate, so it never reached the handler.
`get_request_status` returns `Request Not Sent Successfully` for both — the two 9PSB status
endpoints still disagree, and `upgrade_status` is treated as authoritative.

## 2. What we corrected on our side (done)

Applied in one transaction, guarded and audited (`security_events.type =
kyc_tier_reconciled_to_provider`):

- **Provider-tier mirror** for both wallets refreshed `1 → 2` (it was last read 2026-09-14, before
  the bank completed).
- **1100095030 (Lord Xally)** — held tier 2 but as `SIMULATED` (a legacy local grant that verified
  nothing). Now `VERIFIED`; the bank backs tier 2. Tier unchanged.
- **1100090640 (Godson Chukwuemeka)** — held tier **3**, but the bank confirms tier **2**, and no
  9PSB tier-3 request was ever sent. Corrected `3 → 2`. Tier 3 may be re-granted only after a real
  `walletUpgrade-tier3` completes (the flow wired in PR #633).

### Still open on our side (not auto-fixed, flagged for a person)

- **Duplicate user records.** There is a second "Godson Chukwuemeka" and a second "Xally Lord",
  each with **no wallet**, sitting at tier 3 with nothing behind them. They have no NUBAN to
  reconcile against the bank, so they were left untouched. They need a manual duplicate-merge
  decision.
- **`nin_verified = false` on 1100090640** at tier 2 — left as-is, because we do not know that this
  customer's tier-2 document was a NIN. Do not set it true without evidence.
- **Card/limit effects of the Godson 3 → 2 correction.** A tier write does not revoke an already
  issued USD card; if one was issued under the (unbacked) tier 3, that is a separate compliance
  follow-up.

## 3. Three things to confirm with 9PSB

### a. Webhook Basic-auth — every inbound delivery is being rejected

Every 9PSB inbound call in our history — transfers and the upgrade callbacks — has been rejected
`rejected_bad_auth` (12/12, none ever accepted). The credential IS configured on our side, so it is
a **mismatch**. We have deployed a diagnostic that, on your next delivery, logs exactly which field
differs (username / password / scheme) without exposing secrets. To close it now, please confirm:

1. the exact **Basic-auth username** you send to `https://pulsepay.com.ng/api/webhooks/psb`;
2. that you send it as `Authorization: Basic base64(username:password)` (not a bearer or custom
   header);
3. that the webhook URL and credential are **registered against our profile** on your side.

We can rotate and re-share the password on request.

### b. `PSB_BASE_URL` is plaintext HTTP to a bare IP — confirm the production host

Our production WaaS base URL is **`http://102.216.128.75:9090`**. Two problems:

1. It is **plaintext `http://`** — provider credentials and customer identity data (BVN, NIN,
   documents) travel **unencrypted**. Please provide an **`https`** endpoint.
2. It is a bare IP that our own tooling flags as sandbox/test-shaped. Please **confirm this is the
   correct production host**. If it is in fact the sandbox, then the tier-2 "Completed" results in
   §1 are sandbox behaviour and must be re-confirmed against production.

### c. Tier 3

`wallet_upgrade` serves tier 3 when `proofOfAddressVerification` is supplied, and there is a
dedicated `walletUpgrade-tier3-base64` for a tier-2 → tier-3 move. We have wired the dedicated
endpoint. Please confirm: which tier-3 endpoint is current, whether `upgrade_status` reports tier 3,
and whether the same §9b webhook fires for a tier-3 approval (see `docs/9psb-reply-2026-09-15-tier3.md`).

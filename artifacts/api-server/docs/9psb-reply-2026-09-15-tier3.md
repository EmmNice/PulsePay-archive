# 9PSB, 15 September — tier 3 endpoints, and the webhook URL they asked for

## 1. What 9PSB told us

> The endpoint you called to upgrade to tier 2 is also the same endpoint to upgrade to tier 3,
> provided you passed proof of address verification.
>
> If you upgraded to tier 2 and wish to upgrade to tier 3 later on, there is a separate endpoint
> that is strictly for tier 2 to tier 3 upgrade.

So there are two routes to tier 3, and which one applies depends on whether the customer is already
at tier 2:

| Situation | Endpoint | What makes it a tier 3 request |
| --- | --- | --- |
| Upgrading straight to tier 3 in one step | `POST /waas/api/v1/wallet_upgrade` — the same call we use for tier 2 | `proofOfAddressVerification` is supplied |
| Already tier 2, moving up later | a separate tier-2-to-tier-3 endpoint | it is the only thing that endpoint does |

## 2. This CONFIRMS the model already in the code — it does not contradict it

Worth stating plainly, because it means no rework:

- **One endpoint serving both tiers** is already how `PsbAdapter.upgradeWalletTier` is built. It
  takes a `tier` parameter and, at `src/payment/adapters/PsbAdapter.ts:411`, adds
  `proofOfAddressVerification` to the required-field list **only** when `params.tier === "3"`.
  That is exactly the rule 9PSB have now stated.
- **The sequential ordering** is already encoded: `MIN_PROVIDER_TIER_FOR_TIER3 = 2` in
  `src/kyc/providerTier.ts`, whose docblock reads *"tier 3 is the step ABOVE tier 2, not an
  alternative to it… a tier 3 request is a request to move a tier-2 wallet up, not a way to skip a
  level."* 9PSB describing a dedicated tier-2-to-tier-3 endpoint is that same fact from their side.
- **A tier 3 approval is already handled on the way back in.** `parsePsbUpgradedTier`
  (`src/psb-format.ts:193`) returns `2 | 3` from their `"Account upgraded to tierX"` message, and
  `applyAccountUpgrade` grants `GREATEST(kyc_tier, reportedTier)`. So if they approve a tier 3, we
  record 3 rather than flattening it to the `PSB_UPGRADE_GRANTS_TIER = 2` default.
- **Both separate endpoints are already declared**, from their Postman collection:
  - `POST /waas/api/v1/walletUpgrade-tier3-multipart` — `psb-waas.ts:1256`
  - `POST /waas/api/v1/walletUpgrade-tier3-base64` — `psb-waas.ts:1270`

## 3. The honest gap on our side

**Neither tier-3 endpoint is called by anything.** Both are declared in `psb-waas.ts` and have no
caller anywhere in the codebase — verified by grep, not by assumption. Nothing else calls
`wallet_upgrade` with `tier: "3"` either.

That is the direct cause of the discrepancy recorded in `src/kyc/providerTier.ts`:

> three customers held tier 3, granted by an admin approving a proof of address. No code path had
> ever sent `wallet_upgrade` with `tier: "3"`, so 9PSB had never been asked.

So today, tier 3 at PulsePay is a local grant by an admin who has reviewed a proof of address, and
9PSB do not know about it. That is a real gap, and it is not urgent to close before tier 2 works —
tier 2 is the blocker — but it should not be described as working.

## 4. Questions back to 9PSB

1. **Which tier-3 endpoint is current?** We hold two from your Postman collection —
   `walletUpgrade-tier3-multipart` and `walletUpgrade-tier3-base64` — and your message refers to
   one. Which should we integrate, and is the other retired?
2. **Is the base64 variant subject to the same 100,000-character-per-image limit** you confirmed for
   the tier 2 documents?
3. **Does a tier 3 outcome emit the same §9b webhook**, with `"Account upgraded to tier3"` in
   `message`? We already read the tier out of that string, so if the wording differs for tier 3 we
   need the exact text.
4. **Does `upgrade_status` report tier 3 requests too**, or is there a separate status call? This
   matters because we refuse to grant a tier on the webhook body alone — the status API is our
   authority, so a tier 3 with no status endpoint could not be confirmed.
5. **For a customer already at tier 2, does the dedicated endpoint still need `bvn` and `nin`?** The
   collection shows `accountNumber, bvn, proofOfAddressVerification, nin`, which suggests yes.

## 5. The webhook URL they asked us to confirm

**`https://pulsepay.com.ng/api/webhooks/psb`**

That single URL receives every event type. Notes for their configuration:

- **A bare URL is fine.** The handler classifies the event from the payload shape and treats
  `?event=` as a hint only, so no query string is required.
- Event-specific URLs, if their platform prefers them:
  - account upgrade — `https://pulsepay.com.ng/api/webhooks/psb?event=account-upgrade`
  - inbound credit / transfer — `https://pulsepay.com.ng/api/webhooks/psb?event=transfer`
  - reversal — `https://pulsepay.com.ng/api/webhooks/psb?event=reversal`
- **Authentication: HTTP Basic**, on every request. Username and password were sent privately; they
  are not in this repository and are not reproduced here. If the password needs reissuing, use
  `POST /api/admin/diag/psb/webhook-credential` (super-admin) — note that changing it requires a
  redeploy, because the values are read at process start.
- **Reachability probe, unauthenticated:** `GET https://pulsepay.com.ng/api/webhooks/psb/ping` →
  `{"ok":true,"provider":"psb","server":"pulsepay","timestamp":"…"}`. This confirms the path is live
  without exposing any configuration, and it is the quickest way for them to prove the URL resolves
  from their network.
- **The acknowledgement we return** is exactly what they specified:
  `{"success":true,"status":"success","code":"00","message":"Acknowledged"}` — lowercase `status`.

### Please also confirm, on your side

Whether that URL and the Basic credential are **registered against our profile**. Nothing in our
code sends you a callback URL, so registration is manual on your side and we cannot verify it from
here. This has been our open item since 29 August.

One correction to something we told you earlier: we previously said we had *never* received an
`account_upgrade` webhook. That claim rested on a table that could not have recorded a delivery we
rejected — a defect on our side, now fixed and deployed. Every delivery is recorded from this point
whatever its shape or outcome, so if you send one we will be able to tell you exactly what we did
with it. The question is now "please confirm the URL and credential", not "we know you never called".

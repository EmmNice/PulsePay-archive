# Go-live checklist

Things deliberately relaxed, defaulted or left pointing at a sandbox so the product could be tested
before launch. Each one is a real control or a real endpoint that must be put back or pointed at
production. Nothing here is a nice-to-have.

## Controls switched off for testing — restore before launch

### Manual balance adjustment: dual control and the finance role
`artifacts/api-server/src/routes/routes.ts` — `PATCH /api/admin/users/:userId/balance`

Removed at the product owner's explicit instruction, because the restriction was **unusable rather
than strict**: neither admin account holds `is_finance_admin` or `is_super_admin`, so the role gate
answered the uniform admin 404 (the console showed "Error / Not found"), and dual control then
required a second admin *holding the finance role* to approve — which no account could be. There was
no path through it from the admin UI at all.

Still in force: admin-only + admin 2FA + IP allowlist, the KYC balance cap, the atomic locked
UPDATE, and the audit log. Every adjustment remains attributed to the admin who made it.

**To restore**, put both back on that one line:

```ts
app.patch("/api/admin/users/:userId/balance", isAuthenticated, isAdminMiddleware,
  isFinanceAdminMiddleware, dualControl(DUAL_CONTROL_ACTIONS.USER_BALANCE_ADJUST), …
```

and — this is the part that was missing the first time — **grant `is_finance_admin` to both admin
accounts**, or the approval path is again a wall rather than a gate. The `USER_BALANCE_ADJUST` policy
entry in `fourEyes.ts` was left in place so nothing else has to be rebuilt.

Creating money by hand is the highest-risk action in the product. This should be the first item
restored.

## Environment still pointing at sandboxes

- **`VTPASS_BASE_URL` is unset**, so it defaults to the VTpass **sandbox**. Must be
  `https://vtpass.com` before launch. Sandbox prices are fiction — a DStv bouquet quoted ₦7,900
  there against ₦19,000 live — and the bill-price guard compares the two.
- **`SWERV_BASE_URL` is unset**, so the card issuer defaults to
  `https://sandbox.swervpay.co/api/v1`. Must be the production host before launch. This one is
  quieter than the others and worse for it: an unset variable produces NO warning anywhere,
  because the readiness URL check only examines variables that are actually set. So a deployment
  with live Swerv keys and no `SWERV_BASE_URL` sends every card request to the sandbox, and the
  customer is handed a card that looks real and can never transact.

  It is deliberately not made to refuse-on-unset the way `PSB_BASE_URL` does: flipping that would
  take card issuing offline on any deployment relying on the default, which is an operational
  decision rather than a code one. `go-live.test.ts` pins that this entry exists so the variable
  cannot be forgotten silently.
- **Swerv is on `sk_dev_…` keys.** Sandbox card funding always ends `PROCESSING → FAILED` and
  reverses, so card funding cannot be proven working until live keys are in place. The sandbox
  also **accepts a freeze and never applies it** — `POST /cards/{id}/freeze` answers
  `"Card frozen is processing"` and the card is still `freeze: false` a minute later — so the
  freeze cycle can only be proven end to end on live keys.
- **`sandboxPhoneOtpActive` is true** in the readiness probe. Phone OTP must be real at launch.

## Webhook source-IP allowlist — OFF, and must be ON in production

**Status: deliberately off for sandbox testing. This is a pre-production blocker.**

`WEBHOOK_IP_ALLOWLIST_ENABLED` and `WEBHOOK_ALLOWED_IPS` are both unset, so
`webhookIpAllowlist` returns `next()` immediately and inbound webhooks are authenticated by
Basic auth alone. 9PSB confirmed on 2026-09-10 that their **test** environment egresses from any
address, so no allowlist is possible or needed there — and they offered their official
**production** callback ranges separately.

Before launch:

1. Get 9PSB's official callback IP ranges.
2. Set `WEBHOOK_ALLOWED_IPS` to them, then `WEBHOOK_IP_ALLOWLIST_ENABLED=true`. **In that order** —
   the middleware fails CLOSED with a 503 when the flag is on and the list is empty, which is
   correct but will reject every callback until the list is supplied.
3. Verify a real callback still lands (`auth_ok` in the webhook receipt log, not `rejected_bad_auth`).

**Do not weaken the production restriction to make a test pass.** The flag existing and being off
is an honest posture; the flag being on with an empty list used to fail OPEN, which
misrepresented the deployment as protected while doing nothing, and is why it now 503s instead.

**The opposite direction is a separate requirement, easy to confuse with this one:** 9PSB must
whitelist **PulsePay's egress IP on THEIR side** for our *outbound* API calls. That is a network
concern and deliberately not an application filter — see the comment on `webhookIpAllowlist`.

One correction recorded here because it cost time: the webhook-credential diagnostic used to state
that our endpoint is "IP-restricted ahead of Basic auth" **unconditionally**. It is not — that is
only true when the flag is on. The text now reports the deployment's actual posture, so nobody
chases callback IPs that a sandbox test does not need.

## Credentials pasted into a chat transcript — rotate

Expo (`EXPO_TOKEN`), Railway project token, and the Swerv business id and secret key were shared in
conversation while debugging. Rotate all three; none of them can be considered private.

## Known provider limits to design around, not bugs to fix

- **No merchant-token API at Swerv.** "Connected Subscriptions" cannot work for a Swerv-issued card;
  the row is hidden via `supportsMerchantTokens` and freezing the card is the honest alternative.
- **No card-PIN API for USD Visa/Mastercard.** `cardPinCurrencies = ["NGN"]` is settled fact from
  Swerv, not caution. The naira Verve card's PIN does reach them (`PATCH /cards/{id}/pin`).
- **Card controls (online payments, contactless, spending limit) are PulsePay-side only.** Swerv
  exposes no per-card controls API, so these are enforced by PulsePay's own checks and the copy says
  so. Freezing the card is the only control that reaches the issuer.

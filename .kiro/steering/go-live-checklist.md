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

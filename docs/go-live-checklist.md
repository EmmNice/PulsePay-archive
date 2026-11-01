# Go-live checklist

Things deliberately relaxed, defaulted or left pointing at a sandbox so the product could be tested
before launch. Each one is a real control or a real endpoint that must be put back or pointed at
production. Nothing here is a nice-to-have.

## Facial enrollment (Identity Vault) — off until proven in sandbox

`FACIAL_ENROLLMENT_PROVIDER` is unset, so every facial endpoint answers 503 and nothing is sent to any
provider. Before turning it on in production:

1. Complete the Smile ID **sandbox** device checklist in `docs/identity-vault.md` §6. No real Smile ID
   call or real face check has been made yet; every biometric test so far uses a simulated provider or
   mocked HTTP.
2. Get legal sign-off: an NDPA DPIA, consent wording, a Privacy Policy update naming Smile ID, and the Smile ID DPA.
3. Set `IDENTITY_INDEX_KEY` (64 hex). Without it, duplicate-identity detection is off in production.
4. Set `SMILE_ID_BASE_URL=https://api.smileidentity.com`, live `SMILE_ID_PARTNER_ID`/`SMILE_ID_API_KEY`,
   and `SMILE_ID_CALLBACK_URL`, and allowlist the callback domain with Smile ID.
5. Agree how revoked enrollments (`provider_deletion_status = PENDING`) are deleted at Smile ID.

## Controls switched off for testing — restore before launch

### Manual balance adjustment — DONE, and no longer a direct mutation

`PATCH /api/admin/users/:userId/balance` applied a balance change immediately, guarded only by "is an
admin". Dual control had been switched off because it was **unusable rather than strict**: no account
held `is_finance_admin`, so the role gate answered the uniform admin 404 and the approval path required
a second admin holding a role nobody had. Restoring it as-is would have re-created a wall, not a gate.

It has been replaced rather than restored. The direct route now answers **410** with a pointer; it moves
no money. In its place:

| | |
|---|---|
| `POST /api/admin/balance-adjustments` | raise a request — customer, amount, reason, evidence |
| `GET /api/admin/balance-adjustments` | the review queue |
| `POST /api/admin/balance-adjustments/:id/approve` | approve **and apply**, in one step |
| `POST /api/admin/balance-adjustments/:id/reject` | reject with a stated reason |

Rules, in `artifacts/api-server/src/admin/balanceAdjustment.ts` as pure functions:

- **Four eyes by default.** The requester cannot approve their own request. Finance Admin or Super Admin
  only — being an admin is not enough.
- **Super Admin is the final financial authority.** They may approve their own request, or an expired
  one, and it is recorded as an override naming the rule bypassed. No second approval is required when
  the Super Admin takes the final action.
- **Test actors rehearse, never execute.** A staff account flagged `is_test_actor` may walk the whole
  workflow against a customer that is also a test account; it can never approve against a real customer,
  and never in production. Those checks sit **above** the override, so a test account carrying
  `super_admin` is not a way through.
- **Already-decided is not overridable by anyone** — approving twice would move the money twice.

Still in force from before, re-checked *at approval* rather than trusted from request time: the KYC
balance cap, the atomic locked UPDATE, the duplicate-refund guard, and full attribution in the audit
trail. A Super Admin override also raises an `admin_balance_override` security event, and a test account
reaching for real money raises `admin_test_actor_blocked`.

**What remains for the owner:** grant the roles. `is_finance_admin` to the people who should raise and
approve adjustments, and `super_admin` only to the owner. The workflow refuses everyone until somebody
holds a role — deliberately, but it does mean nothing can be adjusted until the grant is made.

The review screen is the next admin build; the endpoints are recorded in the console wiring audit's
`OPS_ONLY` list with that reason. Shipping the server side first is intentional — the direct route is
retired now rather than after a UI exists, so there is no window in which one administrator can still
move money alone.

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

**Provider session response samples:** the 9PSB WAAS collection contains only redacted session-cookie
placeholders. The former samples remain reachable in Git history, so ask 9PSB to invalidate the
corresponding sessions (or rotate its session-signing state) before closing the exposure. Redacting the
current file is not a replacement for provider-side invalidation.

## Known provider limits to design around, not bugs to fix

- **No merchant-token API at Swerv.** "Connected Subscriptions" cannot work for a Swerv-issued card;
  the row is hidden via `supportsMerchantTokens` and freezing the card is the honest alternative.
- **No card-PIN API for USD Visa/Mastercard.** `cardPinCurrencies = ["NGN"]` is settled fact from
  Swerv, not caution. The naira Verve card's PIN does reach them (`PATCH /cards/{id}/pin`).
- **Card controls (online payments, contactless, spending limit) are PulsePay-side only.** Swerv
  exposes no per-card controls API, so these are enforced by PulsePay's own checks and the copy says
  so. Freezing the card is the only control that reaches the issuer.

## 9PSB VAS transaction-reference namespace — permanent production identity

**`PSB_VAS_REFERENCE_ERA` retains its legacy name, but it is no longer a short database era.**
It is PulsePay's permanent, provider-global 9PSB VAS namespace. 9PSB accepts references from 18 to
25 characters and deduplicates them beyond a single PulsePay database; a fresh database can otherwise
reuse a local transaction id and receive response code `300` for an already-known provider reference.

- Allocate exactly **eight uppercase alphanumeric characters beginning with a letter**, for example
  `N7Q4K2X9`. Record the allocation outside the database and **never reuse or rotate it** for another
  PulsePay deployment/database.
- New vends are `9P` + product letter + namespace + 13-digit local transaction id (24 characters).
  Example airtime reference: `9PAN7Q4K2X90000000000010`.
- Legacy 18-character references and historical two-character `R8` references stay readable for
  delayed status checks and callbacks. They must never be generated for a new vend.
- A blank, short, malformed, or otherwise invalid nonempty value disables new 9PSB vends while
  credential-backed recovery remains available. Verify `/api/diag/readiness` shows both
  `psbVasReferenceEra.configured: true` and `features.bills: true` before re-enabling traffic.
- For rollback, leave the variable nonempty. The rollback precursor deliberately treats any nonblank
  value as a kill switch, preventing an older binary from minting collision-prone legacy references.

When investigating 9PSB, search provider logs and statements by both the bare reference and its
provider-side `PPY-` prefixed form. A `300` result is terminal in PulsePay's current integration and
is refunded immediately; do not manually credit again unless the matching `REFUND-<transaction-id>`
ledger credit is absent.

# Web ↔ mobile parity: what was fixed, and what was left

Audit taken while adding document-gated name corrections. Method: grep both client trees for
`/api/...` strings and for cross-client mirror declarations, then read the call sites.
**264 distinct endpoint paths in web, 140 in mobile, 105 shared.** ~128 of web's 159
extra paths are `/api/admin/...`, which is web-only by construction (`AdminApp.tsx`, and the
build-time `adminHeaders.admin.ts` / `adminHeaders.customer.ts` alias), so those are expected
and excluded below.

## Fixed in this branch

| Finding | Fix |
|---|---|
| Web collapsed every session-check failure into "signed out", so a 502 mid-deploy showed a signed-in customer the login form. Mobile already distinguished this. | `SessionCheckFailedError` + a "Can't reach PulsePay" state with a retry. `session-check-vs-signed-out.test.ts` |
| Mobile's palette is a hand-typed transcription of web's CSS tokens with no test reading both — this already shipped a blue app against a coral web app for two design generations. | `designTokenParity.test.ts` converts web's HSL to RGB and compares within rounding, and sweeps for mobile tokens with no web source |
| Mobile posted JSON to a route the server had made multipart-only, so every correction request from the app failed. | Multipart submit + the assertion that would have caught it |
| The mirror test for `changeRequestLogic.ts` compared export-name sets, which could not express a legitimate platform difference without being weakened to a subset check. | An explicit three-entry allowlist, each entry asserted present on the platform that claims it and absent on the other |

## Left alone, deliberately

### "Unified session tracking" is an architectural change, not a cleanup

The two clients are independent implementations, and the differences are not accidents:

- **Different endpoint.** Web `GET /api/auth/user`; mobile `GET /api/auth/me`.
- **Different transport.** Web relies on the browser cookie jar with `credentials: "include"`.
  Mobile hand-manages the cookie in SecureStore (`lib/sessionCookie.ts`), accepting both
  `pulse_user_session` and `connect.sid` for version skew. That file exists because of a real
  bug — the client watched for `connect.sid` while the server issued `pulse_user_session`,
  which is the "signed out at random times" report.
- **Different failure taxonomy.** Mobile has `SESSION_ENDED_CODES` and a rule that only a real
  401 may destroy a stored credential, with a carve-out for the `requireRecentActivity` 401 on
  money-out routes. Web has no equivalent.
- **Different step-up factor.** Web is WebAuthn (`/api/auth/webauthn/*`); mobile is device
  biometrics plus PIN (`/api/auth/biometric/*`). These are not interchangeable for one account.

Unifying these means changing how sessions are held on both clients — the thing that most
recently caused customers to be signed out at random. It needs its own branch and its own
decision about which model wins. Doing it as a footnote to a name-correction feature would
be the wrong order.

**Remaining divergences worth a decision, in priority order:**

1. **Web treats 403 as signed out** (`use-auth.ts`), so a suspension reads as a sign-out.
   Mobile routes named 403 codes (`EMAIL_NOT_VERIFIED`, `FACIAL_VERIFICATION_REQUIRED`) to the
   right unfinished-step screen. Web has a suspension screen, but only reaches it when the
   session survives. Worth fixing; touches suspension handling, so not folded in here.
2. **Web does not clear the query cache on sign-IN**, only on sign-out; mobile clears on both.
   The gap is a session that expires server-side without a logout, after which a different
   customer signs in on the same browser and the first paint can come from the previous
   customer's cache. `auth-cache-isolation.test.ts` covers the logout path only.
3. **No idle logout on web at all.** `CustomerApp.tsx` records that the previous one was
   unreachable code and was removed. Mobile has idle-expiry messaging. This is a policy
   question — a banking app arguably wants one — rather than a defect.

### Endpoint asymmetries that are product decisions, not drift

Mobile-only: QR (`/api/qr/*`), saved-card funding (`/api/wallet/funding-cards`,
`/api/wallet/fund-card/charge-saved`), business verification, `/api/support/handoff`,
`/api/onboarding/states`, push-token deletion. Web-only: account deletion, passkeys,
`/api/pricing/fee-preview`, `/api/users/by-account`, support ticket messaging/escalation,
`/api/pin/reset-*`, card archive/reveal/PIN-set.

These are real feature gaps, each of which is a roadmap item rather than a parity bug. Two are
worth flagging as genuine inconsistencies:

- **`POST /api/data/topup` request shapes differ.** `src/lib/api-routes.ts` documents it:
  `amount` is accepted and ignored, kept "so the mobile app, which does send it, keeps
  working". Harmless today, but it means the two clients disagree about the contract.
- ~~**Cable:** mobile calls `/api/cable/subscribe`; web's route registry declares
  `POST /api/cable/pay`.~~ **Resolved, and it was never a real divergence.** Both clients post
  `/api/cable/pay` — mobile at `app/cable.tsx`, web at `src/pages/CableTV.tsx` — and that is what
  the server registers. `/api/cable/subscribe` existed nowhere as a route or a call: it survived
  only in two stale code comments and in this line, which is how a documentation ghost outlives the
  thing it describes. The comments are corrected.

  Worth keeping the shape of the mistake, though: this entry said "**Not verified** … worth ten
  minutes", and it stayed unverified long enough to be quoted as a known defect in HANDOVER.md. An
  unverified claim in a document is read as a finding.

### Mirrored modules with no test enforcing the mirror

The structural cause is stated in the source itself (`mobile/lib/changeRequestLogic.ts`:
"There is no shared package"). Only workspace packages such as `@workspace/pin-policy` are
genuinely shared. These pairs are mirrors by convention, and nothing checks them:

`apiBase.ts` (genuinely different logic — web derives from `window.location`, mobile from an
env var), `errors.ts`, `queryClient.ts`, `lockPolicy.ts`, `discountLogic.ts` (each side is
tested against the server, never against the other), `Logo.tsx` / `PulsePayMark.tsx`,
`SelfieCapture.tsx`, `transactionsLogic.ts` ↔ `transactions.ts`, `homeActions.ts` ↔
`navigation.ts`.

`transactionsLogic.ts` ↔ `transactions.ts` is the one to do first: it claims the two
"classify the same", and a transaction misclassified on one client only is the kind of thing a
customer reports as a missing payment.

## Not determined

- Whether all 105 shared endpoints are called with the same method on both sides. Only the
  divergences named above were checked.
- Whether web's `.dark` CSS scope agrees numerically with mobile's dark palette. The token
  parity test covers light mode only; mobile's dark surfaces are a cool violet
  (`#1E1E2E`, `#2A2A3C`) annotated "per the brief" while its light stack is warm coral, so
  this needs a design answer before it can be asserted.

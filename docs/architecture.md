# Cross-platform architecture: mobile, web, backend

This is the operating model for `artifacts/pulsepay-mobile`, `artifacts/pulsepay-web`
and `artifacts/api-server` together. `mobile-cross-platform.md` covers mobile's own
internal rules (Expo, insets, storage); this file covers how the three apps relate
to each other and to the backend.

## 1. The backend is the only source of truth

Every financial calculation, every security rule, every database write lives in
`artifacts/api-server` and nowhere else. Mobile and web are rendering and input
layers over the same API — neither is permitted to compute a balance, a fee, a
limit, an FX rate, or a PIN/lockout decision locally and trust the result. A device
is an untrusted client; this is already how `pinGate.ts`, `limits.ts` and
`transferHold.ts` are written, and it does not change.

**Consequence that matters day to day:** mobile and web must call the *same*
endpoint for the same action, not two endpoints that happen to produce a similar
result. Freezing a card, changing a PIN, executing a transfer — whichever platform
does it, the other platform's next read of that resource reflects it immediately,
because both read and wrote through the one backend. If a feature ever needs
something the current endpoint doesn't return or accept, the endpoint is extended
for both callers, never forked.

**Before adding any new endpoint or changing an existing one**, check whether the
other platform already calls something adjacent — `grep` both `artifacts/pulsepay-web/src`
and `artifacts/pulsepay-mobile` for the resource name before assuming a route is new.

## 2. Mobile-first for retail/consumer features

New transfers, card management, bill payments, vaults, biometric security, and any
other feature a retail customer uses day to day: **design and build the flow and
its backend routes against mobile first.** Over 90% of usage is mobile; a feature
that ships mobile-only for a while is a feature most customers can already use, and
a feature that ships web-only first is a feature almost nobody can use yet.

Once the backend contract is proven on mobile (tests passing, a real flow working
end to end), port the UI to web against the *same, now-stable* endpoints. Do not
design the API shape for web's convenience and then retrofit mobile onto it — that
inverts the priority and is how the two clients drift onto different request/response
shapes.

Where this has already happened correctly and should stay the pattern: card detail
(`card-detail.tsx`) was explicitly rebuilt to match `VirtualCards.tsx`'s existing web
flow — but going forward, a *new* consumer feature starts on mobile, not web.

## 3. Web-first for admin, compliance and support

Internal tools — the admin dashboard, KYC review, dispute handling, support ticket
queues, compliance overrides, revenue/reporting views — are desktop-operations
software. Build these on `pulsepay-web` first. There is no expectation these ever
need a mobile-first pass; an ops team working a queue needs a wide screen, a
keyboard, and often a table with many columns, which is exactly what web is for and
mobile is not.

## 4. Platform-specific authentication, one account state

Both platforms gate the same server-side decision (`checkPinForDebit` /
`requirePinForDebit` in `pinGate.ts`) but the client-side *prompt* should suit the
platform:

- **Mobile**: native Face ID / Touch ID / Android biometric, backed by
  Keychain/Keystore (`expo-local-authentication` + `expo-secure-store`), with the
  4-digit transaction PIN as the always-available fallback. See
  `lib/biometricPinAuth.ts` and `components/PinStepUp.tsx`'s `biometricScope` prop.
- **Web**: WebAuthn/Passkeys where the browser and the customer's hardware support
  it, with the PIN modal (`PinVerifyModal` / `PinConfirmSheet`) as the fallback —
  the same relationship mobile has between biometrics and the PIN pad, not two
  disconnected mechanisms.

**The account-state constraint**: neither adapter is allowed to become a second,
divergent authorisation path. The server already enforces this correctly — a
biometric grant is scoped (`transfer` / `card_fund` / `card_reveal` /
`card_terminate`), single-use, device-bound, and is checked *after* the lockout and
after the "no PIN configured" refusal, never before (`pinGate.ts`). A web WebAuthn
credential, when it is built, must be issued and verified through the same shape:
its own credential table, its own scope, always subordinate to the lockout, and
revoked wherever `applyTransferHold` already revokes the mobile biometric shortcuts
today — that function is the single convergence point for every credential-adjacent
revocation, and a web credential joins it there rather than getting its own
side channel.

## 5. Functional parity for core banking actions

Transfers (internal and external), card funding, card management (freeze, PIN,
controls, connected subscriptions, termination), balance viewing, transaction
history, and profile management: **100% of the actions available on one platform
must be available on the other**, calling the identical backend endpoint. A gap
here is a bug, not a backlog item — either the action is not ready on both, in
which case it ships on neither yet, or it is ready and both platforms carry it.

Where web's larger screen is a genuine advantage — downloading a PDF statement,
exporting a CSV, reviewing a dense transaction table, filtering months of history —
lean into it. That is additive richness for a data-heavy task, not a substitute for
parity on the underlying action. A customer must never discover that something they
can do on one platform is simply missing on the other.

**Practical check for any PR touching a customer-facing money action:** does the
equivalent screen exist on the other platform, and does it call the same endpoint?
If the answer is "not yet", say so explicitly rather than letting the asymmetry
ship silently — see the parity audit process below.

## Parity audits

When asked to check or restore parity between mobile and web, the audit is:

1. Enumerate every backend endpoint under the feature (`grep` `api.transactions.*`,
   `/api/cards`, `/api/transfers`, `/api/vault` etc. in `routes.ts`).
2. For each endpoint, confirm both `artifacts/pulsepay-web/src` and
   `artifacts/pulsepay-mobile` call it, by literal path.
3. Report any endpoint called by only one platform as a named gap — not a vague
   "mostly in sync" — and say which platform is missing it.
4. Check the *authorisation path* separately from the endpoint: does the platform
   send `pin`, `biometricAuthorization`, or (on web, once built) a WebAuthn
   assertion? A platform that can call the endpoint but only through the weaker of
   the two available auth mechanisms is a partial gap worth naming, not a pass.

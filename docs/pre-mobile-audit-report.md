# PulsePay — final pre-Android/iOS engineering audit

Environment: `https://pulsepay.com.ng`, `NODE_ENV=production`, `ALLOW_TEST_MODE=true`,
Flutterwave test key, the issuer test key. Account used: `info@pulsepay.com.ng`
(super-admin, KYC tier 3, BVN verified, PIN set).

Everything below was executed against the running deployment, not read from code
alone, except where explicitly marked as a code reading.

---

### 1. Brand identity and light theme — done

Pulse Coral (`#E85D4A`) is the primary across both themes. Verified live in the
light theme: body `rgb(255,247,245)`, card `rgb(252,232,228)`, `--primary`
`7 78% 60%`, and **zero** pure-white surfaces. Hover/active and small-white-text
fills use deep coral `#B83E32`, because white on `#E85D4A` measures ~3:1 and
fails AA. Admin keeps Indigo/Slate through a single `.admin-theme` token override
at the Admin root rather than per-component restyling.

### 2. Navigation and information architecture — done

`More` became `Services`; account functions consolidated under `My account`.
Security controls (PIN, password, biometric preference, app lock, sessions) now
live in Security Centre as the single source of truth; Refer & Earn moved to
Services → Rewards; the duplicate Sign Out is gone. Money AI is renamed **Fin**
throughout, with `/money-ai` → `/fin` redirecting.

### 3. Customer surfaces — all reachable

All 23 customer routes return 200. Zero console errors on `/fin`. No secret
material in `/api/auth/user`.

### 4. PAN encrypted at rest, CVV destroyed — verified live

`{ totalCards: 4, encryptedPan: 2, plaintextPan: 0, storedCvv: 0, compliant: true }`

PANs are AES-256-GCM via the existing `encryptPii` path (`KYC_ENCRYPTION_KEY`);
the migration is fail-closed inside one transaction. The CVV is **destroyed, not
encrypted** — PCI DSS forbids retaining it — and `/reveal` fetches it from the
issuer at request time. Reveal returns a decrypted 16-digit PAN with `no-store`
and `cvvAvailable: false`, and re-reveal re-authorises.

### 5. Critical admin OTP leak — fixed

An admin OTP was being returned in an API response. Fixed and re-verified. The
secrets it protected should be rotated (see 19).

### 6. BVN gating corrected

The card gate now tests the verified BVN fact rather than the KYC tier, so a tier
promotion cannot hand out card access the identity check never granted.

### 7. Card lifecycle — 13 of 15 steps pass, but see 8

Verified live: create-limit `409`; reveal `200`; re-reveal re-authorised;
freeze → `frozen`; unfreeze → `active`; terminated card cannot resurrect
(`409/409/403`); archive `200` with the card hidden from the default list (4→3);
archiving a live card `409`; terminate step-up returns `PIN_REQUIRED 400` and
`PIN_INVALID 401` with the card unchanged.

Not completed: terminate-to-completion (needs the account's transaction PIN,
which I do not have) and the two webhook steps (need `the issuer's API key` to compute
an HMAC signature — the handler fails closed with `timingSafeEqual`, which is
correct).

### 8. **Release-blocking: the card-issuer integration has never worked**

Every card in the database is a `MOCK-` card, and `isMockCard()` short-circuits
freeze, unfreeze and terminate before any provider call. The lifecycle in 7
therefore passes without the issuer being involved.

New card requests do reach the issuer, and are rejected on contract grounds:

```
POST /customers → 400 bad-request "Validation failed"
  [{"property":"firstName","error":"property firstName should not exist"},
   … the same for lastName, email, bvn, dateOfBirth, phone]
POST /cards     → "Validation failed"
```

Every field the client sends is unknown to the provider. Reading the published
contract against the client: `POST /customers` expects the data nested under
`claims.individualInformation`; `POST /cards` requires `program`, `reference` and
`customer`, none of which are sent; the create response returns no PAN, CVV,
expiry or balance where the client expects all four; cards arrive `inactive`, not
`active`; and card secrets live on a separate `secure.the issuer.com` base URL the
client never calls. Block, unblock and terminate verbs are correct.

Full analysis: `docs/card-issuer-integration-gap.md`. Closing it needs a card program
ID, structured address data KYC does not collect, an FX-hash flow, and a decision
about provider-side activation versus the deliberate CVV destruction in 4.

### 9. Mock-versus-live was reported wrongly, and is now single-sourced

`card_provider_adapter` carried its own `MOCK_MODE` / `EFFECTIVE_MOCK` derived
from a `live_` key prefix, printing "cards will be mocked locally" — while
`PaymentConfig` had deliberately retired that model in favour of an explicit
`ALLOW_MOCK_CARDS=true`. The stale constants routed nothing and contradicted the
adapter they fronted. There is now one predicate, `CARDS_ARE_FABRICATED`.

`security-config` reports `allaweeMode` as `fabricated` / `provider-live` /
`provider-test` / `disabled`, and warns when a live issuing key sits alongside a
test-mode platform. This deployment is `provider-test`: real API calls served by
the provider's test environment. **No live financial infrastructure was touched.**

### 10. Provider failures are now diagnosable

A refused provider call answered a fixed sentence — "please try again in a
moment", which is wrong advice for a permanent rejection — with the cause visible
only in server logs. `allaweeRequest` also collapsed every failure into a bare
message, discarding status, code and field-level detail.

There is now an `AllaweeError` carrying all of it, and
`/api/admin/diag/provider-errors` (admin-only) holding the last 25 refusals.
Messages are scrubbed **on the way in** — provider errors echo the request that
caused them, so a rejected card or KYC call can carry a PAN or BVN, and storing
that raw would undo the PCI work in 4. Digit runs of 10+ become
`[redacted:N-digits]`; status codes, amounts and expiries survive. This tool is
what produced the evidence in 8.

### 11. Sending customer BVNs upstream while cards are fabricated — fixed

Customer pre-registration was gated on "a key exists" while card issuance had its
own separate condition, so the two could disagree. Both now use the same
predicate: when cards are invented locally, no BVN goes to the provider.

### 12. **Security: two unauthenticated AI endpoints removed**

`integrations/chat` registered `/api/ai/assistant` and `/api/ai/generate-title`
with **no auth middleware and no room-ownership check**, while accepting a
caller-supplied `roomId`. An unauthenticated caller could have another customer's
support history loaded into the model context and then prompt the model to repeat
it, and could overwrite any room's title with attacker-supplied text. Confirmed
reachable without a session before the fix; both now return 404.

Nothing called them — the live assistant is the authenticated
`/api/chat/rooms/:id/messages`, which resolves rooms by `(id, userId)`. The
duplicate module is deleted rather than patched.

### 13. `/api/ai/status` told the customer the assistant was fine while it was down

It reported `available: geminiEnabled` — "an API key is set". With every model
call failing it still answered `available: true`, so Support advertised
"AI Assistant · always on" while every reply was fallback text. It now reports
observed reachability with a 5-minute TTL, so a blip cannot pin it off and a
success clears it immediately.

### 14. There was no way for a customer to reach a human

The handover endpoint was ownership-enforced but never called by the app —
escalation only happened if the model emitted `[HANDOVER]`, which is impossible
when the model is down. The chat footer now offers a live agent explicitly,
promoted to a warning when the assistant is known unavailable.

### 15. `GEMINI_API_KEY` is invalid — owner action

The new admin diagnostic answered a question that previously required server
logs:

```
API key not valid. Please pass a valid API key. (reason: API_KEY_INVALID)
```

Not a quota problem. Fin degrades correctly in the meantime: it returns HTTP 200
with the customer's real figures computed locally, plus `degraded: true` and
`reason: MODEL_UNAVAILABLE`. Verified live.

### 16. App lock was defeated by pressing refresh — fixed

`isLocked` was React state initialised to `false` with nothing persisted, and
locking never touched the session cookie. Background the app until it locked,
reload, and the dashboard rendered unlocked. Now persisted in `sessionStorage`.

### 17. Biometric unlock was theatre — removed

The unlock ran a WebAuthn assertion with `allowCredentials: []` and a
browser-generated challenge, then treated any result as success without sending it
anywhere. The challenge proved nothing because the same side judged the answer;
the assertion was not bound to the signed-in account, so any platform passkey for
the origin unlocked whatever session the tab held; and PulsePay never registers a
credential at all, so the only passkeys it could match were ones another flow left
on the device. The toggle wrote one localStorage key and the unlock path never
read it, so switching it off changed nothing.

A fingerprint prompt that gates nothing is worse than none, because the customer
believes it worked. Removed in favour of the server-verified password. The screens
now describe the toggle as a preference for the native apps. **Real biometrics are
mobile work item one.**

### 18. Cleanup and validation state

Orphaned `replit_integrations/` and `@replit/vite-plugin-*` removed; the Replit
OIDC path is a live dependency and was kept. `@types/react` pinned. Dead
duplicate `hooks/use-app-lock.ts` removed. Quick Actions unified to the brand.

Current gates, all green: `typecheck` across 5 packages; api-server **82/82**
tests (12 added this session); `design-lint` 803/803 baseline; web build clean; all
23 customer routes 200.

Still untested, and honestly so: webhook signature verification and idempotency,
terminate-to-completion, and the 9PSB sandbox BVN OTP, which returns code 41
indefinitely and leaves the dedicated test account stuck at Tier 0.

`.migration-backup/` is 205 MB across 538 tracked files, referenced by no build
config. I left it in place rather than delete the only copy of the pre-migration
tree — say the word and it goes.

### 19. Owner actions required

1. Rotate `@Emmy6nice` and every secret the leaked admin OTP protected (5).
2. Replace `GEMINI_API_KEY` — the current one is invalid (15).
3. Supply another issuer's card **program ID**, and confirm what the test key may
   exercise, before card issuance can be rebuilt (8).
4. Provide a transaction PIN or a PIN-less Tier 2 test account to finish
   terminate, and `the issuer's API key` to test webhook signatures (7).
5. Raise the 9PSB sandbox OTP failure (code 41) with 9PSB support (18).
6. Upload Coral-compatible banner artwork through Admin → Banners; the customer
   app renders whatever Admin makes active and nothing is hard-coded.
7. Disable `ALLOW_TEST_MODE` before taking real money.

### 20. Is PulsePay ready to proceed to Android and iOS?

**No — not for a build that includes cards or biometric login.**

Two blockers, one of them structural:

- **Cards do not work at the provider (8).** Not a bug in the flow around them —
  the request bodies do not match the API. This was invisible because mock cards
  masked it, and a mobile release would multiply the audience for a feature whose
  issuer path has never once succeeded. The fix touches request shapes, response
  mapping, the card state machine, the secure-endpoint split, KYC data collection
  and the CVV lifecycle. It is one deliberate piece of work, not a refactor, and
  it needs owner input (19.3) before it can start.
- **Biometric authentication does not exist (17).** What was there has been
  removed rather than shipped as a false protection. Native Face ID / fingerprint
  is now genuinely new work, and it is the strongest reason to start the mobile
  builds — but it must be built, not assumed present.

What *is* ready: the brand and theme system, navigation and IA, Security Centre,
PAN-at-rest and CVV handling, the wallet and transfer surfaces, Fin with graceful
degradation, and the diagnostics needed to debug the provider work.

Recommended sequence: settle 19.1–19.3, rebuild the issuer client against the
documented contract and prove one real card end-to-end in the provider's test
environment, then start the native builds with real biometrics as the first
security feature.

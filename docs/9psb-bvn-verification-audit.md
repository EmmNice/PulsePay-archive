# 9PSB BVN verification: root cause and fix

Investigation of the reported "9PSB sandbox BVN verification fails with code 41".
Everything below was executed against the deployed sandbox
(`https://pulsepay.com.ng`, `ALLOW_TEST_MODE=true`, 9PSB test credentials,
base URL `http://102.216.128.75:9090`).

No verification was mocked, no KYC was bypassed, and no account was marked
verified by hand. Every tier granted below came from a real 9PSB `SUCCESS`.

## Root cause

**Two defects in our code, plus one fact about the sandbox nobody had written
down.**

### 1. One wrong OTP destroyed the whole verification session

9PSB returns `responseCode 41` for two different situations, distinguished only
by its message:

| message | meaning |
| --- | --- |
| `Invalid or expired OTP. Please try again.` | wrong code — the session is still alive |
| `OTP session not found or expired. Please restart verification.` | the session is gone |

`/api/kyc/verify-otp` treated **every** 41 as a dead session: it set the session
to `EXPIRED` and nulled the recoverable BVN, date of birth and phone it held.

So a single mistyped digit destroyed the session. The customer was told to start
again — and because the reference was now dead, every subsequent attempt,
including one with the correct code, also came back 41. One typo became a
permanent loop. That is what "BVN verification is broken, code 41" was.

Both messages contain the word "expired", so the discriminator has to be the
mention of the *session* (or of restarting), never "expired" alone.

### 2. A retry reused a reference the provider had already burned

The re-initiate path reused the previous `transactionRef`, reasoning that a
stable reference makes a retry idempotent. It does not, here: 9PSB consumes the
reference on the first initiate **even when that call fails**, and refuses the
second with `96 Duplicate transaction reference`.

Captured live, in order:

```
POST identity/initiate   → 417 / 02  Fee debit failed, please try again      (provider transient)
POST identity/initiate   → 400 / 96  Duplicate transaction reference          (our retry, same ref)
POST identity/verify-otp → 400 / 41  OTP session not found or expired
```

No OTP session ever existed, so the customer faced an OTP box that could never
accept anything — the same dead end by a different route, reachable whenever the
provider's fee debit blips.

### 3. The sandbox environment fact

- 9PSB sandbox accepts **any syntactically valid 11-digit BVN** at initiate. It
  does not check the BVN against a fixture list, so there is no "correct test
  BVN" to find. `22222222222`, `22030120402` and `22345678901` all behave alike.
- The OTP is sent to the phone on the provider's own BVN record — masked as
  `0704*****80` — not to the number we submit. A tester cannot receive it.
- The sandbox OTP is the fixed value **`123456`**. Discovered by testing
  candidates against the provider: `123456` returns `SUCCESS 00` with a full
  identity payload; `000000`, `111111`, `1234`, `12345` all return `41`.

So `code 41` in the current sandbox means exactly "wrong OTP" — which it was,
because the code cannot be received and was being guessed. Defect 1 then made
that guess permanent.

## What changed

| # | Change | PR |
| --- | --- | --- |
| 1 | Sandbox-only 9PSB identity diagnostics (`rawWaasCall` + three super-admin routes) so the provider's unedited envelope is visible | #71 |
| 2 | Code 41 disambiguated by message; a wrong code keeps the session and reports `canRetry` | #72 |
| 3 | Removed `POST /api/kyc/verify-bvn` — a dead duplicate of Tier 1 containing a hardcoded KYC bypass for one email address | #72 |
| 4 | 9PSB failures recorded in `providerDiag` before being thrown | #72 |
| 5 | `open_wallet` duplicates adopt the existing wallet via `get_wallet` instead of failing forever | #72, #73 |
| 6 | Provider's transient fee-debit failure (417/02) classified retryable | #72 |
| 7 | Sandbox OTP surfaced from the server (`sandboxOtp`, test mode only); the KYC screen no longer hardcodes `123456` | #72 |
| 8 | A fresh `transactionRef` per initiate | #74 |
| 9 | Declined Tier 2 answers 502 `TIER2_PROVIDER_REJECTED`, not an internal 500 carrying a function name | #75 |

### The KYC bypass (change 3) deserves its own note

The removed route opened with:

```js
if (user.email === "info@pulsepay.com.ng") {
  await db.update(users).set({ bvnVerified: true, kycTier: 1, … });
  return res.json({ success: true, kycTier: 1, message: "BVN verified." });
}
```

One hardcoded address could reach Tier 1 with no BVN submitted, no provider call
and no BVN stored — `bvnVerified: true` alongside `bvnEncrypted: null`. It hands
transaction limits to an unverified identity, which is what the CBN tiering rules
exist to prevent, and it leaves an account that later fails anything needing a
real BVN while every diagnostic reports it as verified. The route had no caller
anywhere in the web app, the mobile app or the scripts.

It is also the most likely explanation for "BVN verification worked before": an
attempt made with that address succeeded instantly without 9PSB being involved.

## Tests performed

Fresh customers each time, registered through the real signup flow with real
email OTPs (mail.tm inboxes on `@emalupe.com`).

**A. Happy path, API** — signup → email OTP → login → `POST /api/kyc/tier1` →
`202 PENDING_OTP` with `sandboxOtp: "123456"` → `POST /api/kyc/verify-otp` with
`123456` → `200 { success: true, kycTier: 1 }`, account number `1100090671`.

**B. The regression that mattered** — same flow, but a **wrong** code first:

```
verify-otp 000000 → 400 { code: "OTP_INVALID", canRetry: true }
identity-session  → still PENDING_OTP        ← the fix; previously EXPIRED and unrecoverable
verify-otp 123456 → 200 kycTier 1, account 1100090688
```

**C. Full journey in a browser** (Playwright, real UI) — login → `/kyc` → BVN
form → hit the provider's transient `02`, UI showed "Verification in progress …
we will safely resume it without asking you to start over" → **Continue
verification** (re-initiated with a fresh reference) → OTP screen showed
*"Sandbox: 9PSB sends the code to the test record's own phone (0704\*\*\*\*\*80),
so use the fixed test code 123456"* → wrong code `000000` gave an inline "That
code isn't right", form still usable → `123456` → BVN row showed **Verified**,
progress **33%**, "BVN verified. Add your NIN to unlock USD cards."
Final state: `kycTier 1`, `bvnVerified true`, `identityStatus VERIFIED`, account
number `1100090712`.

**D. Database/state consistency** — `/api/kyc/status`, `/api/auth/user` and
`/api/virtual-account` all agree after each run: tier 1, BVN verified, identity
`VERIFIED`, a 9PSB account number stored with `bankCode 120001`.

**E. NIN / Tier 2** — reaches the provider and is refused:
`wallet_upgrade → 400 / 96 "Request Failed"`, nested detail
**`Kindly input valid ID type`**. The tier is never granted locally:
`ninVerified` stayed `false` and `kycTier` stayed `1` throughout. Tried
`NIN`, `National ID`, `NATIONAL_ID`, `nin`, `NIN Slip`, `Voters Card`,
`International Passport`, `Drivers License` — all rejected; `1` passes the ID-type
check and fails later with no diagnostic.

**F. Regression checks** — removed route returns 404; the diagnostics return 401
to anonymous callers; typecheck clean across 5 packages; api-server 82/82;
design-lint 803/803 baseline; web build clean; all customer routes 200.

## Answers

1. **Root cause** — our handling of provider code 41 (one wrong OTP destroyed the
   session, making the failure permanent), compounded by reusing a
   provider-consumed reference on retry. The sandbox fact that made it
   unavoidable: the OTP goes to a fixture phone and the fixed sandbox code is
   `123456`.
2. **What changed** — the nine items above.
3. **Exact test performed** — A to F above.
4. **Test result** — pass. BVN verification completes end to end via API and via
   the browser, including recovery from a wrong code and from the provider's
   transient failure.
5. **Does BVN work now** — yes.
6. **Does NIN work** — the path is correct and safe but cannot complete: 9PSB
   rejects the document bundle's `idType`, and its accepted vocabulary is not in
   any document we hold. Tier 2 remains blocked.
7. **Needs owner or provider action**
   - **9PSB: the accepted `idType` values** for `wallet_upgrade`, plus whether
     the rest of the Tier 2 bundle is expected as base64 or via
     `wallet_upgrade_file_upload`. This is the only thing standing between us and
     Tier 2.
   - **9PSB: confirm the identity endpoints are supported.**
     `identity/initiate` and `identity/verify-otp` are absent from the WAAS
     Postman collection **and** from the VAS API document — both of the specs
     9PSB has supplied — yet they carry the entire KYC gate and work in
     production. An undocumented endpoint can change without notice, and this one
     is the only thing standing between a new customer and a verified identity.
     This is now the most important provider question open.
   - **9PSB: the identity fee.** Initiate intermittently fails with
     `02 Fee debit failed`. We now treat it as retryable, but a KYC step that
     depends on a debit succeeding needs the funding arrangement confirmed before
     production.
   - Nothing else. The two code defects are fixed and deployed.

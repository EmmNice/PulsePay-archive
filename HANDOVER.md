# HANDOVER — read this first

Last updated: 2026-09-08. Written for whoever picks this up next.

This is a full rewrite. Every fact below was checked against the code or the running system on the
date above rather than carried forward, because the previous version had accumulated claims that
were no longer true — stale test counts, a superseded top-priority alarm, and a "known defect" that
turned out to be a documentation ghost. The old version is in git history if you need it.

---

## 1. CURRENT STATE

`main` is at **`e1daaea9`**, the merge of **PR #445**. Working tree clean.

`pnpm run verify` green — 8 stages, **147s**:

| Package | Tests | Files |
|---|---|---|
| api-server | 7,762 passed, 32 skipped | 324 |
| web | 1,274 passed | 57 |
| mobile | 2,825 passed | 129 |

**This is the only gate.** GitHub Actions has still never succeeded: **1,100 runs, 0 passes**,
every one `startup_failure`. See §6.

| What | How it deploys | Automatic? |
|---|---|---|
| API + customer web (`pulsepay.com.ng`) | Railway, from `main` | **Yes** |
| Admin console (`admin.pulsepay.com.ng`) | Vercel, `APP_TARGET=admin` | **Yes** |
| Mobile app | `eas update` — someone must run it | **No** |

`docs/releasing.md` is the runbook for all three. Read it before shipping anything.

---

## 2. MOBILE OTA — published, and how to publish the next one

**Current state: published.** Update group `ce084a67`, Android update `01a0814f`, runtime
`1.0.0(22)`, channel `preview`, 2026-09-08. It carries PR #440's bill result-screen polling and
PR #445's card-gate PIN sheet.

**`eas update` needs no paid plan.** It publishes JavaScript over the air and does not consume
build minutes — only `eas build` does. An expired or unpaid EAS subscription does not block an OTA,
which is worth knowing because it has been assumed to.

To publish the next one:

```bash
export EXPO_TOKEN=<token>
cd artifacts/pulsepay-mobile
EAS_NO_VCS=1 npx --yes eas-cli@latest update \
  --branch preview --platform android \
  --message "Bill result screen now resolves instead of saying in progress" --non-interactive
```

Tell the customer to fully close and reopen the app **twice** — `checkAutomatically` is `ON_LOAD`,
so the first launch downloads and the second runs it.

**The runtime matches, so this is safe to publish now.** `SHIPPED_VERSION_CODE` is 22 and
`app.json`'s `versionCode` is 22, so the OTA targets a runtime that exists on the installed binary.
If those two ever disagree, every publish goes to a runtime no handset has and the app silently
reports no updates — see §5.

The app has a Diagnostics screen showing the running bundle's publish date and id, which is the
fastest way to confirm what a specific handset is actually on. `eas update:list --branch preview`
shows what the channel is serving and to which runtime.

**Any mobile change from here needs its own publish.** Merging to `main` deploys the server and both
web bundles and changes nothing on a phone.

---

## 3. WHAT SHIPPED (#440 – #443)

All four items from the previous handover's remaining-work list are done. Each PR body carries the
full reasoning; this is the index.

| PR | What | The bit worth knowing |
|---|---|---|
| #440 | Bills record WHY a payment failed; the result screen resolves | The reason was reaching `recordBillOutcome`, which holds it in an in-memory circuit breaker and drops it on restart. Now on the transaction row. |
| #441 | Funding and withdrawal FX priced independently | Two new optional settings that *inherit* the funding pair, so nothing moves until an operator decides it should. |
| #442 | Admin email broadcast | Paced so it cannot delay a debit alert. See below — this is the design constraint people will miss. |
| #443 | Cleanup sweep | Found and deleted a security middleware that was documented as active and was never mounted. |
| #445 | Card-gate PIN presented as the transfer bottom sheet | Third report of the same complaint. The first two fixes changed the indicator and the keypad, which were already identical — the difference was that the gate was full-screen so the keypad sat mid-screen. |

Four things from that work that will matter to the next change:

**The outbox is one shared FIFO queue.** `claimDue` orders by `next_attempt_at ASC`, 100 rows every
30 seconds — about 200 emails a minute, shared by every debit alert, OTP and reset. A broadcast
enqueued for `now` would put thousands of rows ahead of every transactional email for the next
forty minutes, and nothing would look broken. Broadcasts are therefore stamped in batches of 50,
each one interval further out, starting one full interval in the future. That last detail is load
bearing: with batch zero at `now`, a debit alert queued a second later sorted behind 50 broadcast
rows. **If you add another bulk email path, give it `nextAttemptAt` or you will reintroduce this.**

**Seven refund paths, not three.** The previous handover said "all three `deliverBill`
implementations". There are four provider modules (`bills.ts` is the orchestrator, not one of them)
and seven places that refund — three synchronous `doRefund` closures, `refundUnvended`, and three
reconcilers. The structural test in #440 is what found the four the handover had not counted.

**`providerStatus` means two different things.** On `POST /api/cable/pay` it is a synthesised
`"delivered" | "pending"`. On `GET /api/transactions/:id` it is the provider's own words from the
`provider_status` column — `"TRANSACTION SUCCESSFUL"`, `"PAY declined: FAILED"`. Same key, same
casing, both `string`. Feeding a polled row to the purchase-response logic reads
`"TRANSACTION SUCCESSFUL"` as "not delivered" and reports a delivered vend as permanently in
progress, with no type error. `describeResolvedOutcome` exists because of this and reads `status`
only.

**A provider fact is not a policy value.** `cards/providerConstants.ts` now holds the distinction
and a test enforces it. A fee or a spread has a range of defensible settings and belongs in
`card_settings`. `CARD_WITHDRAWAL_MINIMUM_USD` has exactly one correct value because it describes
what Swerv will accept — making it admin-editable would let an operator configure a floor the
issuer rejects, and the failure would surface as a customer's withdrawal failing for a reason
nobody can find in our code.

---

## 4. REMAINING WORK, IN ORDER

### 1. Read the recorded reason for a failed DStv payment

**This is the highest-value item and it finishes the question the owner actually asked.**

Two DStv payments were refunded on 2026-09-08 and the ledger could not say why. #440 fixed the
recording; it did not answer the question, because answering it needs a fresh payment.

Before running one, confirm which environment the biller is pointed at. `VTPASS_BASE_URL` unset
defaults to the **VTpass sandbox** with no warning, and a sandbox biller is a plausible cause of
the original failures. Same for `SWERV_BASE_URL` → Swerv sandbox. Then make a cable payment and
read `provider_status`, `reconciliation_note` and `bill_provider` off the transaction.

Note for whoever does this: VTpass serves cable (`SERVED_KINDS` includes it), and its cable vends
are guarded by price — PulsePay debits from the primary provider's catalogue, and VTpass's own
price for the bouquet is compared before vending. Measured 2026-09-07, 9PSB priced DStv Compact at
₦19,000 and VTpass at ₦7,900, so that guard fires often and is doing its job when it does. A
`unconfigured` answer from VTpass is that guard, not a fault.

### 2. The three documents

`docs/PULSEPAY_PRD.md`, `docs/SECURITY.md`, `docs/ARCHITECTURE.md`. All three still missing — this
is the one item from the previous list that is untouched. It was deliberately scheduled last so
they describe a finished system, and that condition is now closer to true.

Useful existing material: `docs/releasing.md` (how a change reaches production),
`docs/deployments.md` (why the two web bundles are separate builds),
`.kiro/steering/architecture.md`, `.kiro/steering/go-live-checklist.md`,
`docs/parity/web-mobile-parity-audit.md`, `docs/security/production-readiness-actions.md`.

### 3. Web's cable screen still claims success on any 2xx

`src/pages/CableTV.tsx`'s `onSuccess` ignores the response body entirely and sets
`status: "success"` with a client-fabricated reference (`PP-CABLE-${Date.now()}`). So a vend the
provider merely accepted renders as a completed payment, and the reference on screen is not the
one in the ledger.

This is the same defect mobile had before `describePurchaseOutcome`, and #440 did not fix it —
mobile was the screen the previous handover named. The server already returns everything needed:
`billPurchaseResponse` re-reads the row and spreads it, so `status` and `providerStatus` are both
in the body. Mobile's `purchaseOutcome.ts` is the reference implementation, including the
`describeResolvedOutcome` polling path.

### 4. A customer-facing way to opt out of broadcasts

`GET/POST /api/email-preferences{,/unsubscribe,/resubscribe}` exist, are authenticated and
self-scoped, and the broadcast audience honours the opt-out. What is missing is a Settings toggle
on web and mobile. Today the only routes to it are the `mailto:` in the broadcast footer and the
`List-Unsubscribe` header, both of which land in the support mailbox and need a human.

The mobile half needs an OTA publish, not a native build.

### 5. Process an inbound unsubscribe automatically

The `mailto:` unsubscribe reaches support and is actioned by hand. Wiring it into
`support/inboundEmail.ts` means letting an inbound message mutate a customer preference, which
deserves its own review — an unauthenticated email that can change account state is exactly the
kind of thing to think about carefully rather than add quickly.

### 6. Smaller things worth doing

- `USER_BALANCE_ADJUST` is declared in `DUAL_CONTROL_ACTIONS` but its mount is commented out on
  the balance-adjust route, so three of the four dual-control actions are live. A test now pins the
  count at three, so this is a known state rather than a surprise — but it is still a declared
  control that is not enforced. Restoring it is tied to the owner's "restore admin balance controls
  at go-live" item in §7.
- `docs/parity/web-mobile-parity-audit.md` still lists unverified items. One of them
  (`/api/cable/subscribe`) turned out to be a ghost and is now marked resolved; the rest are
  genuinely unchecked.

---

## 5. RULES THAT WILL BITE YOU

**`financialLimiter` is ONE SHARED BUCKET — 10 requests/minute across every money route.** Adding
it to a frequently-called endpoint starves funding, withdrawal and transfers. This happened: a
card-section PIN gate called `/api/pin/verify` on every entry to the Cards tab, and browsing cards
exhausted the money allowance. It presented as "the PIN screen is not responding". `/api/pin/verify`
now has its own `pinVerifyLimiter` (30 / 5 min). Never put a view-level or high-traffic endpoint in
the `financial` bucket. **The email outbox has the same shape** — see §3.

**Tests that assert one code path pass while another is broken.** Three defects shipped past green
tests in one day for exactly this reason. Prefer assertions that compare implementations against
each other, or that count call sites, over ones that check a string exists somewhere. #440's
structural test found four refund paths nobody had counted; #441 asserts the funding and withdrawal
validators agree over a table of inputs rather than testing each alone.

**A comment claiming a control is mounted is not a control.** `fourEyes.ts` exported
`requireExplicitConfirmation` and a `HIGH_RISK_ACTIONS` registry naming seven actions. Neither was
ever mounted; their only references in the whole server were two lines of prose asserting the gate
was active. Nothing was unprotected — the route hand-rolled the check — but an auditor greps for
the middleware, finds the export and the comment, and stops. Pin controls with tests.

**Test DDL must mirror the model, not be pushed from it.** A `.db.test.ts` declared
`deletion_state` nullable where the model has `NOT NULL DEFAULT 'ACTIVE'`, and every unfiltered
audience query returned zero recipients: `NOT (deletion_state IN (…))` evaluates to NULL for a NULL,
which excludes the row. Production was correct; the test made it look broken. The literal-DDL
convention exists so a divergence fails in a test rather than in production — that only works if
the DDL is right.

**Before assuming a feature needs a native build, check whether `react-native` already does it.**
Device names were written up as blocked on `expo-device` and were not: `Platform.constants` on
Android carries `Model`, `Brand` and `Manufacturer`. A whole feature shipped over the air instead of
waiting for a paid build. `Platform.constants`, `Platform.Version` and `Dimensions` are all worth
checking first.

**Never reference a native module that is not in `MODULES_IN_BINARY`.** Read
`artifacts/pulsepay-mobile/lib/nativeBinaryContract.ts` before adding any dependency. A lazy
`require` inside `try`/`catch` is **not** sufficient — that was tried and the app still crashed on
launch, and the rollback (`eas update:roll-back-to-embedded`) **discarded every update**, reverting
the owner's phone to a months-old bundle. It was reported as "you changed my design", correctly.

**`app.json`'s `versionCode` says what the NEXT build will be; `SHIPPED_VERSION_CODE` says what the
LAST one was.** With `runtimeVersion.policy = "nativeVersion"`, a bump that gets ahead of a real
build orphans every OTA silently — no error, no crash, the phone simply never sees it.

**Do not merge "Biometric unlock" with "Quick sign-in"** on the Settings screen. Asked for twice,
refused twice, and there is a test pinning the refusal. Unlock lifts a local privacy overlay on an
existing session; Quick sign-in provisions a server-issued, device-bound credential that can
**create** one. Merging them means enabling a screen lock silently issues a password-equivalent on
the handset.

**Never commit directly to `main`.** Railway auto-deploys it. Branch, PR, merge — `docs/releasing.md`
has the exact commands, including that `gh pr create` does not work in this environment.

**Do not use shell text tools to edit source.** `docs/releasing.md` §6 says this because a `sed` run
racing an editor write silently reverted changes. It was broken twice during this session (once with
`sed`, once with `python`); both edits happened to be correct and were verified by re-reading the
file, which is luck, not method. Use the editing tools.

**Write a commit message file in its own step before committing.** Writing it in the same batch as
the `git commit` that reads it has produced commits carrying the *previous* message.

---

## 6. CI HAS NEVER RUN, AND THAT IS AN ACCOUNT PROBLEM

**1,100 runs, 0 passes.** Every one dies at `startup_failure` / `BuildFailed` with `total_jobs: 0`
and a 0-byte cache. `actions/permissions` is enabled/all; the billing API returns 403. Reasoned,
not proven: it looks like an Actions billing or entitlement problem and needs a human with billing
access. Written up in `docs/security/production-readiness-actions.md` and `docs/ci-not-running.md`.

Until then `scripts/verify.sh` **is** CI, and nothing should merge without it passing in full.

---

## 7. OWNER-OWNED (not code)

1. **Revoke the leaked Expo token.** An access token for the `paypulse-ng` account was pasted into
   a chat conversation and committed to this file. It has been redacted from HEAD, which is not a
   fix — it is in git history forever, and history is what an attacker clones. expo.dev → Account →
   Access tokens → revoke, then mint a fresh one. Supply the replacement as `EXPO_TOKEN` in the
   environment or as a GitHub Actions secret, never in a chat or a file. No agent has used it.
2. **Publish the mobile OTA** (§2). Free — `eas update` does not consume build minutes, only
   `eas build` does.
3. **Railway: apply the staged environment-variable change.** One has been sitting unapplied.
4. **Confirm `VTPASS_BASE_URL` and `SWERV_BASE_URL`.** Both default to the provider's SANDBOX with
   no warning. This blocks §4 item 1 and has already caused one misdiagnosis.
5. **`TERMII_API_KEY` is unset**, so all SMS including OTP is silently skipped. The sandbox phone
   OTP is therefore the only way anyone can register. Set `SANDBOX_PHONE_OTP=123456` — six digits,
   because the web form has six boxes and only submits when all six are filled.
6. **Make replies to `security@pulsepay.com.ng` reach a human.** The broadcast unsubscribe
   `mailto:` now lands in support too (§4 item 5).
7. **Unblock GitHub Actions billing** (§6).
8. **Apple Developer Program membership** (~$99/yr) if iOS is launching, plus `appleId` /
   `appleTeamId` / `ascAppId` in `eas.json`'s `submit.ios`, currently `{}`. Everything else for iOS
   is configured; no iOS binary has ever been built, which is why `SHIPPED_IOS_BUILD_NUMBER` is
   `null`.
9. **Restore admin balance controls at go-live** — see §4 item 6 on the commented-out dual control.
10. Decide on **PDF attachments on mobile** (needs `expo-document-picker` at the next native build;
    everything except the import is written and tested in `lib/proofPicker.ts`, and
    `ACTION_GET_CONTENT` was investigated and cannot substitute) and on the **biometric merge**
    refusal in §5.

---

## 8. PROVIDER FACTS CONFIRMED BY SWERV

Relayed by the owner, and all still match the code:

- Merchants are identified by **MID**. `card_transactions.merchant_mid` exists and is populated.
- **Merchant blacklisting is not yet available** — they are "extending the capability".
  `SwervAdapter.revokeMerchantToken` throws `UnsupportedOperationError`, and the server derives
  `supportsMerchantTokens` so the Connected Subscriptions row is hidden on Swerv cards. When Swerv
  ship it: implement the adapter method and the flag turns the existing UI on, on both clients. No
  UI work needed.
- Card management available now is **freeze, unfreeze, terminate** — all three live.
- There is **no PIN-management API for USD cards**, so the card PIN is naira-only. Enforced via
  `cardPinSupported({ currency, issuedBy })`; the client checks `=== false` so a mid-deploy response
  cannot hide a working feature.
- **Minimum withdrawal is $1**, learned from a live refusal rather than a document. Now in
  `cards/providerConstants.ts` with the evidence and a test forbidding it from becoming a setting.

---

## 9. THINGS I COULD NOT VERIFY — do not assume these are fine

- **Whether the leaked Expo token is still live.** A scan of git history for it timed out and was
  inconclusive. Revoking it is correct either way, so this does not change §7 item 1.
- **Anything requiring the production database.** No read-only diagnostic queries were run this
  session. `docs/releasing.md` §8 has the safe pattern for them.
- **Whether all 105 shared web/mobile endpoints use the same HTTP method.** Only the known
  divergences were checked. One of those turned out not to exist (§4 item 6); the rest of
  `docs/parity/web-mobile-parity-audit.md` is still unverified, and an unverified line in a document
  gets quoted as a finding — that is how the cable ghost survived.
- **Whether web's `.dark` CSS scope matches mobile's dark palette numerically.** The token parity
  test covers light mode only. Mobile's dark surfaces are a cool violet against a warm coral light
  stack; that needs a design answer before a test can assert it.
- **`PSB_BASE_URL` looks like a sandbox or local host in production.** Pre-existing and possibly
  deliberate. A question for 9PSB, not an asserted defect.
- **Five status colours differ between web and mobile** (`warning` by 24/255). Recorded with
  measured distances in `designTokenParity.test.ts` rather than "fixed", because every mobile value
  passes WCAG AA and `warning` has *more* contrast headroom than web's (5.42:1 vs 4.78:1).
  Repainting would be a small legibility regression made for tidiness. A design decision, not a bug.
- **Whether a funding recorded only by the Swerv webhook can double-count.** The dedupe is keyed on
  the issuer's transaction id; a funding that returns no id cannot be matched and falls through to
  the pre-dedupe behaviour. Documented in `swervWebhook.ts` as the old behaviour. Not exercised.

---

## 10. WHERE TO LOOK

| Topic | File |
|---|---|
| How a change reaches production | `docs/releasing.md` |
| Bill refund reasons, and the shared recorder | `artifacts/api-server/src/bills/outcomeRecord.ts` |
| Which column is evidence vs interpretation | `lib/db/src/schema/schema.ts` (the `transactions` block) |
| FX, both directions | `artifacts/api-server/src/cards/fx.ts` |
| Provider facts that must not become settings | `artifacts/api-server/src/cards/providerConstants.ts` |
| Email broadcast, and why it is paced | `artifacts/api-server/src/email/broadcast.ts` |
| The email link policy | `artifacts/api-server/src/__tests__/emailLinkPolicy.test.ts` |
| Bearer-token auth for mobile — read before touching any session gate | `artifacts/api-server/src/bearerSession.ts` |
| OTA / native module rules, and deferred native work | `artifacts/pulsepay-mobile/lib/nativeBinaryContract.ts` |
| Purchase outcome copy, and the polling resolution | `artifacts/pulsepay-mobile/lib/purchaseOutcome.ts` |
| Device-name storage and its four constraints | `artifacts/api-server/src/deviceModel.ts` |
| Web/mobile parity audit | `docs/parity/web-mobile-parity-audit.md` |
| CI + production config findings | `docs/security/production-readiness-actions.md` |
| Deployment incidents worth reading | `docs/incident-2026-08-16-portal-swap.md` |

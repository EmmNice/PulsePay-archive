---
inclusion: always
---

# HANDOVER — PulsePay, 4 September 2026

Written by the previous agent at the end of a long session. **Read this before touching mobile or
the card fee engine.** Delete this file once the queue below is cleared.

Production is healthy: `main` = `afb90d6`, Railway SUCCESS, `https://pulsepay.com.ng/api/health`
returns 200. Working tree clean. PRs #293–#312 all merged and deployed.

Test baselines — if these numbers drop, you broke something:

| Package | Tests |
|---|---|
| `artifacts/api-server` | **5262** pass / 32 skip |
| `artifacts/pulsepay-web` | **859** pass |
| `artifacts/pulsepay-mobile` | **1701** pass |
| `lib/nigeria` | **56** pass |

Gate: `pnpm verify --fast` from the repo root. It is the ONLY CI — GitHub Actions can never run
(the account has a $0 budget; every workflow returns `startup_failure`).

Run the FULL `pnpm verify` before pushing, not `--fast`. The script says so itself: `--fast` skips
the production builds and the mobile Hermes bundle, which are the only gates that catch a missing
module or syntax Hermes rejects. It costs ~100s.

⚠️ **`pnpm --filter @workspace/pulsepay-web run design-lint` FAILS on `main` — 751 against a 605
baseline**, and has for some time. `pnpm verify` does not run it, which is how it drifted 146 over
unnoticed. Measure clean `main` before blaming your own branch; #310 was verified to add zero. Worth
its own change — `pages/Admin.tsx` alone is 461 of the 751 — either fixing the top offenders or
re-baselining deliberately. Note it is a plain **text scan including comments**: a docblock that
quotes the bracketed arbitrary-value syntax counts as a violation of itself.

---

## 1. ⛔ THE MOBILE APP — READ THIS FIRST

**DO NOT PUBLISH AN EAS UPDATE to validate a hypothesis.** It costs the owner an outage per
attempt. Publishing to RESTORE the UI is a different matter and is now the outstanding action — see
`artifacts/pulsepay-mobile/docs/restore-the-ui-over-the-air.md`.

> ✅ **CORRECTED BY THE OWNER, AND HE IS RIGHT.** Two claims in this section were false:
>
> **"OTA updates crash the app" is too broad.** The owner watched #279–#289 arrive over the air on
> the v20 APK on the evening of 3 Sep and they worked. OTA delivery is fine. The crash window
> begins with #290.
>
> **"You need a new APK for the UI" is false.** Every screen is JavaScript and ships over the air —
> which the owner proved by receiving them. A new binary is only needed for the three native
> modules #290 added, none of which draw anything.
>
> **What actually removed the UI was `eas update:roll-back-to-embedded`**, which discards EVERY
> update rather than the last one, pinning the phone to the bundle inside the 3 Sep 19:32 binary.
> That is why the design "went back". It is a channel state, not a lost build, and it is still the
> current state.
>
> Two checkable mistakes caused the rest, both now covered by
> `lib/__tests__/nativeBinaryContract.test.ts`:
>
> 1. **#290 bumped `versionCode` 20 → 21 with no build.** `runtimeVersion.policy` is
>    `nativeVersion`, so updates went to runtime `1.0.0(21)` — a runtime no device has. The phone
>    silently received nothing. Reverted in #291.
> 2. **#290 added three native modules absent from the v20 binary.** #291's lazy-`require` guards
>    are genuinely correct — verified — and the app crashed anyway, because a guard still puts the
>    module in the bundle. **#312 removed the references entirely**, so the OTA path is provably
>    free of them. Nothing that worked was lost: on v20 both code paths already took their
>    fallbacks on every device.
>
> Deferred work is recorded in `lib/nativeBinaryContract.ts`, including that a customer who
> reinstalls is still capped at ₦20,000 for 24 hours — an OPEN bug.

### What is known

- The Android app crashes on launch — "PulsePay keeps stopping" — on **every OTA**, and never on
  the bundle embedded in the APK.
- **The floating dock is NOT the cause.** That was tested: an OTA of everything-except-the-dock
  still crashed. The dock and its error boundary were reverted in #299.
- ~~**No launch breadcrumb was recorded**, which is itself evidence. The earliest recorded stage is
  `pinning_started` inside `DeviceIntegrityGate`, the outermost component. Nothing was recorded, so
  **the crash precedes React rendering entirely** — it is during JS module evaluation.~~
- ~~`POST /api/client-error` exists and works. **Zero reports** during the crashes, consistent with
  a native abort that JavaScript never survives to report.~~

> ⛔ **BOTH STRUCK OUT — THE CRASH IS NOT LOCALISED. Do not act on the module-evaluation claim.**
>
> The silence was the reporting mechanism, not the symptom. A breadcrumb was never transmitted by
> the launch that failed: it was written asynchronously to AsyncStorage and read by the NEXT launch,
> which fired an unawaited `fetch` and then immediately overwrote it. On an app failing every
> launch, that reporting run died too — before the request resolved — having already destroyed the
> evidence. **Zero reports was the guaranteed outcome at any crash depth**, and it cannot
> distinguish "died in module evaluation" from "died in `DeviceIntegrityGate`'s effect" or "died
> decoding a font".
>
> Worse, the recorded stage could go BACKWARDS. `beginLaunchDiagnostics` awaited a storage read then
> wrote `js_loaded` unconditionally, while `fonts_ready` and `pinning_started` are recorded
> synchronously by effects and could land during that await — so a launch that died at the integrity
> gate could be recorded as having stopped before React rendered. That is the shape of the claim
> above.
>
> And "`DeviceIntegrityGate`, the outermost component" came from a **stale docstring**. It has not
> been outermost since `ErrorBoundary` was moved above it, and `RootLayout` returns `null` until
> fonts resolve, so the first committed tree contains no gate at all.
>
> All three fixed in **#309**: a durable queue that only forgets a failure once the server confirms
> it, monotonic stages, and the comment corrected. **The practical consequence: the rollback to the
> embedded bundle now delivers every accumulated failure with its stage.** So the next time an OTA
> is attempted, the recovery launch reports what actually happened — diagnosis no longer costs an
> outage per bit of information.
>
> Also verified in #309: the three post-APK native modules have **no** top-level static import
> anywhere; both uses really are lazy `require` inside `try`/`catch`, as §1 says below. So that
> hypothesis still cannot explain a module-evaluation crash, and nothing about it was changed.
>
> The one thing that genuinely runs before React on the launch path is
> `SplashScreen.preventAutoHideAsync()` (`app/_layout.tsx:51`) plus ~18 `.ttf` requires pulled in
> transitively by the two `@expo-google-fonts/*` packages — asset resolution being the one
> launch-path behaviour that differs between an OTA and the bundle in the APK. **Flagged as a
> structural difference, NOT a diagnosis.** Nothing has been changed about it.

### The leading hypothesis, unproven

Three native modules were added to `package.json` **after** the v20 APK was built:

```
expo-application  ~7.0.8
expo-crypto       ~15.0.9
expo-navigation-bar ~5.0.10
```

Native code cannot ship over the air, so these do not exist in the binary. All three use
`requireNativeModule` (the **throwing** variant, not `requireOptionalNativeModule`). Both call
sites are on the launch path:

- `hooks/useSystemChrome.ts` → called from `app/_layout.tsx:355`
- `deriveHardwareDeviceId()` in `lib/api.ts:108` → called during auth init

Both wrap the `require` in `try/catch`, which *should* be sufficient for a JS throw — so the
hypothesis explains the pattern but not the timing. **Do not treat it as diagnosed.**

### Two ways forward

**A. Remove the dependency from the OTA path** (no build needed). Delete the three `require` calls
and the features that need them. Both were explicitly deferred to "the next native build" anyway:
`expo-navigation-bar` only sets nav-bar *button* colour (the real white-band fix is
`expo-system-ui`, which IS in the APK), and `expo-application`+`expo-crypto` derive a hardware
device id that falls back to a stored random id.

**B. Pay for one EAS build (~$1–2, or $19/mo Starter includes $45 credit).** The owner has said he
will do this. **This is the correct fix** — see §2.

### Current OTA state

The `preview` branch's newest Android directive is **roll-back-to-embedded** (group `7c0d0927`).
Devices run the bundle compiled into the v20 APK. Latest APK:
`https://expo.dev/artifacts/eas/eYKSeTrusoHxU_67LHfCKgcoDqNvXtLjXrv-WcE7zY0.apk`

**`versionCode` must stay 20** for any OTA to reach the installed app. `runtimeVersion` policy is
`nativeVersion`, so runtime = `1.0.0(20)`.

### If you must roll back

Use `eas update:republish --group <id>` and **be patient about propagation**. Do NOT reach for
`update:roll-back-to-embedded` — see §2 for why it caused a second incident.

---

## 2. ⚠️ THE APK/`main` GAP — the structural risk

The v20 APK was built **3 Sep 18:32 UTC**, from commit `2ae5068`. Sixteen mobile commits have
merged since, touching **22 files across 17 screens**. All of that exists ONLY as an OTA bundle
layered on a stale binary.

`roll-back-to-embedded` does not undo the last update — **it discards every OTA**. Using it wiped
#280–#295 from the owner's phone: the bank-transfer redesign, Add Money, support centre, dashboard,
saved cards, subscriptions, drawn PIN keypad, cable cards, vault UI. The owner reported it as "you
changed my design"; he was right and the previous agent initially told him transfer was unaffected,
which was wrong.

**A fresh APK removes this entire class of risk.** Until then, every mobile improvement sits on a
foundation that cannot run it, with no safe recovery lever.

---

## 3. 💳 CARD MAINTENANCE FEE ENGINE — the live work in progress

### The reported incident

```
card #3   frozen       nsf_day=7    balance $2.18    wallet ₦0.30    ← the complaint
card #4   terminated   nsf_day=30   balance ₦5,000   wallet ₦0.30    ← MOCK card
```

Three distinct faults:

1. **The fee debits the NGN wallet only.** `chargeMaintenance` guards on
   `wallets.balance >= feeNgn`. A fully funded USD card whose owner holds ₦0.30 is
   indistinguishable from someone who will not pay. **This was the root cause.** Fixed in #306.
2. **The customer was never told.** All four NSF stages call `emailUser`, whose own comment says it
   *"sends email and nothing else — no in-app row, no push."* The account has **zero** in-app
   notifications across all four cards. The grace period ran correctly and silently. Fixed in #306.
3. **Nothing stopped termination of a funded card.** Fixed in #303.

All three are now closed in code. **Neither of the two cards in the incident has been remediated** —
card #3 is still frozen holding $2.18 and card #4 is still terminated holding ₦5,000. #306 stops it
happening again; it does not go back and fix them. Card #3 should collect and unfreeze on the next
cron run now that its own balance is a valid source — **check that it did.** Card #4 is terminated
and needs the residual refund below, or an operator.

> ⚠️ **Card #4 is `MOCK-NGN-1782511652574-06gaa`, `provider=null`, currency NGN — ₦5,000, not
> $5,000.** The previous agent misreported this as dollars and alarmed the owner about a breach that
> does not exist. **There is no security breach; the ₦5M cap is holding and no wallet exceeds it.**
> Always quote currency + funding trail + mock-vs-live before naming a money figure.

### Already shipped

- **#303** — `routes.ts`, `stage === "terminate"` branch: refuses to terminate a card with any
  balance (or an unparseable one). Leaves it frozen, raises
  `card_termination_blocked_balance` at high severity. Tests:
  `src/__tests__/cardMaintenanceBalanceGuard.test.ts` (11).
- **#304** — `src/cards/feeWaterfall.ts`: pure decision core. `planFeeCollection()` returns which
  source to debit. Order: **target card's own balance → another NGN card → main NGN wallet.**
  Tests: `src/cards/__tests__/feeWaterfall.test.ts` (22).
- **#306** — the core is **wired in**, and faults 1 and 2 above are both closed. `chargeMaintenance`
  reads the target card (from the row the claim `UPDATE` returned, so fresh and locked), any other
  eligible NGN card, and the wallet, all inside the charge transaction; calls `planFeeCollection()`;
  debits the chosen source with a `>=` guard in its own `WHERE`. `notifyUser` now runs alongside
  `emailUser` at all four NSF stages. Tests: `cardMaintenanceWaterfallWiring.test.ts` (36),
  `cardMaintenanceNsfNotifications.test.ts` (26). 17 negative controls, all caught.

  Decisions in the wiring worth not undoing:

  - **One ledger row per movement.** A card-paid fee writes `sourceAmountNgn: null` — the column
    means "what the customer paid in naira" and no naira moved, so the equivalent would assert a
    wallet debit that never happened. A fee paid by a *different* NGN card is recorded against
    **that** card, not the target, because a per-card statement reconciles against that card's own
    balance.
  - **`card.status` is passed to the plan, not `claimed.status`.** The claim may have just set
    `active` to lift an NSF freeze, so the post-claim value would never show the decision a frozen
    card — and frozen-but-debitable is the case that matters.
  - **`CARD_FEE_AMBIGUOUS_SOURCE`** is thrown, and deliberately NOT caught as NSF. A `ngn_card`
    source can only be the other card while the cron bills USD cards only; if NGN cards ever
    become billable, this fails loudly instead of debiting the wrong card.
  - **The plan is captured outside the `try`** so the NSF rollback does not discard it. Both log
    lines name the source now.
  - **NSF dedupe key is `card_nsf:<cardId>:<cycle>:<stage>`** — card so two overdue cards do not
    silence each other, cycle so next month is a new event, stage so the day-0 notice does not
    suppress the termination notice. The stage is read from the loop variable, never hardcoded per
    branch; hardcoding it is what clustered all three warnings into one stage last time.

Two decisions in the waterfall worth preserving:

- **A FROZEN card CAN be debited** (`isCollectable`). By the time a fee is overdue the card is
  usually already frozen, so refusing would mean the freeze permanently blocks the payment that
  lifts it. A TERMINATED card cannot — that balance is owed back to the customer.
- **A non-positive/non-finite FX rate selects NO source.** A zero rate makes `feeNgn` zero, so a
  naive version would "successfully" debit ₦0, clear the arrears and write the fee off in silence.
  A USD card can still pay at a broken rate (no conversion needed).

### NEXT TASK — the deposit-triggered instant sweeper

When a deposit lands in the wallet **or on a card** while a fee is pending or overdue, attempt the
waterfall immediately rather than waiting for 02:00. Without it, a customer who tops up at 09:00 on
the day of the freeze still gets frozen and stays frozen for up to 24 hours — and now that the card's
own balance is a valid source, a card *funding* is also a moment a stuck fee becomes collectable,
which it was not before #306.

The collection logic is already factored for this: `planFeeCollection()` is pure and
`chargeMaintenance`'s claim is idempotent per cycle, so a sweeper can call the same path and a race
with the cron resolves to `"already"` rather than a double charge.

**This is a live money path. Its own focused change, its own tests.**

### Then, in order

1. **Residual refund before termination.** Refund a terminated card's remaining balance to the
   wallet, then close. This is what would let #303's guard terminate instead of refusing.
2. **Full timeline** per the owner's spec: T-2 upcoming notice, Day 0 charge, Day 3 overdue, Day 7
   freeze, Day 14 terminate. Note the current constants are `NSF_FINAL_WARNING_DAY = 7` and
   `NSF_TERMINATION_DAY = 10` in `src/cards/fees.ts` — the spec asks for 14. Changing
   `NSF_TERMINATION_DAY` moves a date the customer has already been told in writing (the emails
   interpolate it), so it needs the notice wording checked in the same change.
3. **Tell the customer when termination is REFUSED.** #303's guard leaves a funded card frozen and
   raises `card_termination_blocked_balance` for an operator, but says nothing to the owner of the
   card. After #306 this should be rarer — the balance that blocks termination is now usually the
   balance that pays the fee — so measure how often it actually fires before building for it.

> ⚠️ The first real exercise of #306 is the 02:00 cron. The wiring tests are **source assertions** —
> `chargeMaintenance` is a closure inside `registerRoutes` and cannot be invoked without booting the
> server against a live issuer. They prove the structure, not that the money moved. Read the first
> `[CardMaint]` log lines after a run: they now name the source (`collect $2.00 from usd_card`) or,
> on failure, what every source held.

---

## 4. 🌐 WEB — the only thing that ships safely today

Web deploys on merge to `main` and reaches the owner immediately. **Prefer web work while mobile is
blocked.**

### Web-vs-APK bill screen gaps (audited)

| | APK | Web |
|---|---|---|
| Meter/smartcard name verification | yes | **DONE #302** |
| Cable package cards | yes | ❌ |
| Discount pills (data, cable) | yes | ❌ |
| Sticky pay CTA (data) | yes | ❌ |
| Auto-renew toggle | yes | ❌ |

The remaining four need `lib/discountLogic.ts` (`quoteDiscount`, `discountBadge`) and a
`useDiscountRules()` hook ported from mobile to shared code. **That is a shared-module refactor,
not a styling pass** — which is why the previous agent stopped rather than starting it.

### Tier-1 brief audit (most of it already existed)

Genuine gaps remaining: **receipt PDF/image export**, **segmented `All｜Transfers｜Bills｜Cards`
tabs**, **shimmer skeletons**.

**Bank logos — DONE in #310**, on both platforms. What shipped is a *tile* (the bank's short name on
its brand colour), not drawn trademarks: thirty hand-drawn approximations in a banking app invite a
customer to stop reading the name, and the repo already had the right contract for this — the
coloured tile is always painted and a licensed logo composites over it later, changing no call site.

The part worth knowing: the short bank label was being derived **twice, differently** — mobile's
tested regex table said "GTB" where web's inline `.replace(" Bank","")` said "Guaranty Trust". It now
lives once in `@workspace/nigeria` (`banks.ts`), and mobile's `bankShortCode` delegates to it while
keeping its name, so its 31 existing tests pass untouched as the equivalence proof.

⚠️ Unlike `discos.ts`, the authoritative key is the **NAME**, not the provider code — deliberately,
because the bank list is 9PSB's, fetched at runtime and growing whenever a fintech is licensed, so a
hardcoded NIP table would be unverifiable constants. `codes` is an accelerator; **when the two
disagree the name wins.** Do not "fix" this to be code-first.

Sites still without a tile, and why — all need a type or schema change rather than a styling pass:
`UnifiedReceipt` (name only, and it renders into share text and print output where a logo is
meaningless), mobile `CheckoutSheet` (its `rows` are `{label, value}` strings with no slot for a
node), mobile `add-money` and `BalanceCard` (`VirtualAccount` in `lib/types.ts` omits `bankCode`
though the DB column exists). And `Transactions.tsx:335` reads `t.recipientBank`, which appears to
be a **dead branch** — the `transactions` table carries no bank column at all (the `recipient_bank`
column belongs to `disputes`). Confirm against a live payload before treating it as a display site.

Already shipped: **#300** dark surface ramp — `#000000` / `#1E1E2E` / `#2A2A3C` as **theme tokens**,
neutral hue moved 220→240 for temperature coherence. Light mode untouched.

> The owner asked for those hexes three times and was refused twice, correctly — as *literals in
> components* they are invisible in light mode. As **tokens** they are right. A test sweeps
> components for those hexes; do not reintroduce them inline.

⚠️ **The launch surface is coupled across five places** — `index.css --background`, `app.json`
splash + `android.backgroundColor` + `androidNavigationBar`, the web `theme-color` meta, and
`lib/launch-sequence`. Two tests enforce agreement. Change them together or you get a visible flash
on every cold start.

---

## 5. 🔌 SWERV (card issuer)

**There is no sandbox and the owner has NO key** — his account is not yet verified and KYB documents
are outstanding. He is submitting them. **Nothing can be tested against Swerv right now.**

Confirmed by Swerv in writing (recorded in `.kiro/steering/swerv-provider-contract.md` — read it):

- Sandbox simulates **wallet/collection funding only**. It can NEVER emit `card.transaction`
  (APPROVED/DECLINED/REVERSE) or `card.charges`.
- Status ladder: `PENDING → APPROVED → (ACTIVE | FAILED) → (FREEZE | TERMINATE)`. Note the
  imperative mood — we were matching only `frozen`/`terminated` and **ignoring `FREEZE`/
  `TERMINATE`**, so a card the issuer had destroyed still read as active and spendable. Fixed in
  #296 (`src/cards/status.ts`, plus `classifyProviderIssuanceStatus`). `APPROVED` is deliberately
  NOT active; `FAILED` is deliberately NOT terminated.
- **No HMAC on financial webhooks, no timeline.** Auth is a static `X-SWERV-SECRET` only. Replay
  protection must come from our own idempotency.
- **No originating transaction id on `card.charges`, no timeline.** Fees cannot be attributed to
  the authorisation that caused them. Do not reconstruct it by timestamp/amount — that is a guess
  about money.

### NEXT: build a Swerv simulator

Approved by the owner and now the only way this integration can ever be tested. A fake HTTP server
returning Swerv's documented shapes, so `SwervClient` makes real requests. Must drive:

- the full status ladder in sequence
- `card.transaction` APPROVED / DECLINED / REVERSE and `card.charges`
- **duplicate webhooks** (idempotency) and **bad `X-SWERV-SECRET`** (must reject) — the owner
  explicitly asked for these to be "100% locked down"
- a reversal for an authorisation we never saw; an unattributable `card.charges`

Existing pieces to build on: `src/payment/adapters/swerv/__tests__/` (`SwervClient`, `SwervAdapter`,
`webhookEvents`, `status`, `fundSettlement`).

---

## 6. 🔐 ADMIN AUTH DECOUPLING — approved, needs its own session

`is_admin` / `is_super_admin` are **columns on the customer `users` row**. `isAdminMiddleware`
(`routes.ts:2138`) does `db.select().from(users).where(eq(users.id, userId))` and reads them. So
deleting a customer row destroys admin access. There is no separate admin credential store — all
the `admin_*` tables hang off `users.id`.

The owner approved this design:

1. New **`admin_users`** table: own id, email, password hash, role, passkey link, and a **nullable**
   `linked_customer_user_id`.
2. **Dual-check migration** — copy the two existing admin rows across, then run BOTH checks in
   `isAdminMiddleware` for one deploy, logging which authorised. Only drop the `users` columns once
   the log shows every session resolving via `admin_users`. **This is what makes it reversible.**
3. Repoint `admin_webauthn_credentials`, `admin_invites`, `admin_audit_trails`,
   `support_tickets.assigned_to_admin_id`.
4. A test asserting **deleting every customer row leaves admin auth intact.**

Current admins (do NOT delete): `info@pulsepay.com.ng` (super-admin) and
`zillionpeter179@gmail.com` (admin, ₦6,250).

---

## 7. Other open items

- **Legacy Wema accounts.** Exactly two `virtual_accounts` rows have `provider='legacy'` (Wema),
  and they belong to the two admins above. **Each has no other account number**, so retiring them
  strips both of any funding account — and `requireFundingAccount` (#293) then blocks them from
  bills and cards. Needs: provision 9PSB → verify → then retire Wema. Not a deletion.
  ⚠️ The provider string is `psb`, **not `9psb`** — a `LIKE '%9psb%'` filter matches nothing.
- **Customer cleanup.** 14 zero-balance/zero-transaction accounts were deleted this session
  (29 → 15 users), both admin rows verified intact afterwards. Further cleanup waits on §6.
- **Admin "Kill Switches" tab** — built in #296 (`components/admin/KillSwitchPanel.tsx`, 33
  controls). A parity test reads `DEFAULTS` out of `api-server/src/controls.ts`; keep them in step.
- **Vault 30-minute payout hold** — shipped #294. `vault_payouts` table, settlement cron every
  60s, cancel endpoint. Cancellation is compared against `available_at`, **not** request time, so a
  late cron cannot close the window while the money is still there.

---

## 8. Environment gotchas

- Prefix bash: `export PATH="/root/.nvm/versions/node/v22.23.2/bin:$PATH"`
- **`/tmp` does NOT persist between `execute_bash` calls.** Do multi-step work in ONE call — a
  backup-then-restore pattern across two calls WILL lose the backup. This bit the previous agent
  while testing a ReDoS: the negative control hung the suite for 25 minutes, the restore never ran,
  and the vulnerable code was left in the working tree.
- `read_file` needs absolute paths including `/PulsePay/`.
- After schema edits: `cd lib/db && npx tsc -b --force`.
- `gh pr` subcommands **always fail** (GraphQL). Use `gh api repos/EmmNice/PulsePay/pulls -f ...`
  then `gh api -X PUT .../merge -f merge_method=squash --jq '.merged'`. **Verify `.merged === true`
  before publishing anything** — a PR silently failed to merge once and an OTA went to a runtime no
  device had.
- Health check is `https://pulsepay.com.ng/api/health`. `api.pulsepay.com.ng` returns 000
  (pre-existing).
- DB access: pull `DATABASE_URL` from Railway GraphQL (`projectId` `7f57d4cd-…`, header
  `Project-Access-Token`), then `pg` Pool with `ssl:{rejectUnauthorized:false}`.

---

## 9. Lessons from this session — please don't repeat these

The previous agent shipped good work and also made four confident, wrong calls. Every one had the
same cause: **reading one field or running one check, then inferring the rest.**

1. **Told the owner the rollback hadn't touched transfer.** Checked whether the three reverted
   commits contained transfer files — they didn't — but `roll-back-to-embedded` reverts *everything
   since the APK was built*. Wrong test, wrong answer.
2. **Blamed the dock for the crash** and shipped an error boundary for it. A boundary catches render
   errors; this crash precedes rendering. Fixed the wrong layer.
3. **Reported a mock ₦5,000 card as "$5,000"** and told the owner it might be an incident. The
   `currency` column was right there.
4. **Twice dismissed a failing test as a flake.** It was a **31-second ReDoS** on an
   *unauthenticated* endpoint (`/api/client-error`) that could block every transfer and login on the
   platform. It only surfaced on measuring instead of re-running. Fixed in #298 — 31,064ms → 50ms.

Practical rules that follow:

- On any money finding: state **currency**, the **funding trail**, and **mock vs live** before
  naming a figure.
- A failing test is a finding until measured otherwise.
- Never publish a mobile OTA to validate a hypothesis. It costs the owner an outage per bit of
  information.
- Injected negative controls are used throughout this repo and they work — they caught 30+ real
  regressions this session. **Keep doing them**, and remember `/tmp` does not survive between
  calls.
- **Check that a negative control actually injected the fault before believing its result.** Three
  of #306's first controls came back green, which looks like a vacuous assertion but was two bad
  injections: `perl`'s `s///` is non-global, and `status: card.status,` occurs three times in
  `routes.ts`, so the patch landed on line 9273 instead of the intended site. A control that did not
  apply proves nothing, and reads identically to a test that does not work. Grep for the injected
  text first, then run. (The third was a genuinely weak assertion, and fixing it was the point.)
- **A test that pins current-but-wrong behaviour must be inverted, not deleted, when the behaviour
  is fixed.** `cardMaintenanceBalanceGuard.test.ts` pinned the wallet-only defect and said so in a
  message. #306 turned it into the opposite assertion, so the root cause stays pinned from the other
  side.

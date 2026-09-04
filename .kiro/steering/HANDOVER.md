---
inclusion: always
---

# HANDOVER — PulsePay, 4 September 2026

Written by the previous agent at the end of a long session. **Read this before touching mobile or
the card fee engine.** Delete this file once the queue below is cleared.

Production is healthy: `main` = `69ef50a`, Railway SUCCESS, `https://pulsepay.com.ng/api/health`
returns 200. Working tree clean. PRs #293–#304 all merged and deployed.

Test baselines — if these numbers drop, you broke something:

| Package | Tests |
|---|---|
| `artifacts/api-server` | **5196** pass / 32 skip |
| `artifacts/pulsepay-web` | **842** pass |
| `artifacts/pulsepay-mobile` | **1673** pass |

Gate: `pnpm verify --fast` from the repo root. It is the ONLY CI — GitHub Actions can never run
(the account has a $0 budget; every workflow returns `startup_failure`).

---

## 1. ⛔ THE MOBILE APP — READ THIS FIRST

**DO NOT PUBLISH AN EAS UPDATE. You will brick the owner's phone. It has happened twice today.**

### What is known

- The Android app crashes on launch — "PulsePay keeps stopping" — on **every OTA**, and never on
  the bundle embedded in the APK.
- **The floating dock is NOT the cause.** That was tested: an OTA of everything-except-the-dock
  still crashed. The dock and its error boundary were reverted in #299.
- **No launch breadcrumb was recorded**, which is itself evidence. The earliest recorded stage is
  `pinning_started` inside `DeviceIntegrityGate`, the outermost component. Nothing was recorded, so
  **the crash precedes React rendering entirely** — it is during JS module evaluation.
- `POST /api/client-error` exists and works (reports land in `security_events` as
  `type='client_error'`). **Zero reports** during the crashes, consistent with a native abort that
  JavaScript never survives to report.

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
   indistinguishable from someone who will not pay. **This is the root cause.**
2. **The customer was never told.** All four NSF stages call `emailUser`, whose own comment says it
   *"sends email and nothing else — no in-app row, no push."* The account has **zero** in-app
   notifications across all four cards. The grace period ran correctly and silently.
3. **Nothing stopped termination of a funded card.** Fixed in #303.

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

Two decisions in the waterfall worth preserving:

- **A FROZEN card CAN be debited** (`isCollectable`). By the time a fee is overdue the card is
  usually already frozen, so refusing would mean the freeze permanently blocks the payment that
  lifts it. A TERMINATED card cannot — that balance is owed back to the customer.
- **A non-positive/non-finite FX rate selects NO source.** A zero rate makes `feeNgn` zero, so a
  naive version would "successfully" debit ₦0, clear the arrears and write the fee off in silence.
  A USD card can still pay at a broken rate (no conversion needed).

### NEXT TASK — wire the waterfall into `chargeMaintenance`

`artifacts/api-server/src/routes/routes.ts`, `async function chargeMaintenance` (~line 12555).
Currently: claims the card row, then `update(wallets) ... WHERE balance >= feeNgn`, throws
`CARD_FEE_NSF` on failure.

Needs to become: read target card + any other NGN card + wallet inside the transaction → call
`planFeeCollection()` → debit the chosen source with the balance guard still in its own `WHERE`
clause → write the matching ledger row (`card_transactions` for a card debit, `transactions` for a
wallet debit) → snapshot `fxBaseRate` on the row.

**This is a live money transaction. Do it as its own focused change with its own tests.**

### Then, in order

1. **NSF notifications via `notifyUser`.** The previous agent attempted this and **reverted it** —
   the insertions landed in the wrong branches (all three warnings clustered into the "fee due"
   stage) and `NotifyUserInput` requires a **`dedupeKey`**, which exists precisely so a repeating
   cron does not spam. Add `notifyUser` alongside `emailUser` (keep email; three channels), one
   call per stage, `channelId: "transactions"`, and a `dedupeKey` including the stage and the
   billing cycle.
2. **Deposit-triggered instant sweeper.** When a deposit lands in the wallet or a card while a fee
   is pending/overdue, immediately attempt the waterfall.
3. **Residual refund before termination.** Refund a terminated card's remaining balance to the
   wallet, then close. This is what would let #303's guard terminate instead of refusing.
4. **Full timeline** per the owner's spec: T-2 upcoming notice, Day 0 charge, Day 3 overdue, Day 7
   freeze, Day 14 terminate. Note the current constants are `NSF_FINAL_WARNING_DAY = 7` and
   `NSF_TERMINATION_DAY = 10` in `src/cards/fees.ts` — the spec asks for 14.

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

Genuine gaps remaining: **bank logos** (asked 3×, still missing — no `BankLogo` anywhere;
`components/brand/` has only PulsePay marks and FinMark), **receipt PDF/image export**, **segmented
`All｜Transfers｜Bills｜Cards` tabs**, **shimmer skeletons**.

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

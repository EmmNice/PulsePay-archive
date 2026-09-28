# Handover: what to know before real money flows

For the developer taking PulsePay to production. This is not an architecture tour — `docs/architecture.md`
and `docs/PULSEPAY_PRD.md` do that. This is the list of places customer money can be lost, which safety
mechanisms are real, which are installed but **not yet enforcing**, and what has never been proven.

Read this with `docs/go-live-checklist.md` open beside it. That file lists the controls deliberately
switched off and the environment variables still pointing at sandboxes. This file explains the money
risks behind them.

Every claim below cites a file. Where the code says something is unproven, it is quoted rather than
softened.

---

## 1. The single most important thing

**The invariant "two simultaneous requests must never spend the same balance" has never been executed
in this environment.**

It has a test. A good one — 44 assertions in `artifacts/api-server/scripts/ledger-adversarial.cjs`,
including 30 parallel full-balance debits on ₦3,000 where exactly one must win, and 10 identical webhook
redeliveries where exactly one credit must land. It is gate 5 of `pnpm run verify`.

It is skipped unless `LEDGER_TEST_DATABASE_URL` is set, because the normal suites run on PGlite, which is
a single connection and **cannot express two parallel transactions** (`scripts/verify.sh:158-161`). Every
run I have done in this sandbox printed:

```
⚠ SKIPPED — no LEDGER_TEST_DATABASE_URL set.
  The overspend invariant is therefore NOT proven under concurrency by this run.
```

`scripts/verify.sh:163-168` is blunt about the other half: the `ledger-invariant` job in
`.github/workflows/ci.yml` "has never run and cannot run", so these proofs "execute nowhere at all".

**Do this before launch, and make it a release gate:**

```bash
# Starts its own throwaway Postgres container:
artifacts/api-server/scripts/run-ledger-adversarial.sh

# Or against any disposable database:
LEDGER_TEST_DATABASE_URL=postgres://user@host:5432/throwaway pnpm run verify
```

A green `pnpm run verify` **without** that variable proves nothing about double-spend. Treat the skip
warning as a failure until you have seen the gate pass once.

---

## 2. CI has never run. Not once.

GitHub Actions shows ~2,238 workflow runs, **all `startup_failure`**. The cause is billing: the Actions
budget is $0 with stop-usage enabled, so no runner is ever allocated. Nothing in the repository can fix
it — it needs a spending limit set on the GitHub account.

Consequence: **`pnpm run verify` is the only gate that has ever actually executed.** Nine gates, ~225
seconds, from the repo root. Node is not on `PATH` by default in the sandbox:

```bash
export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$PATH"
pnpm run verify
```

Until Actions is funded, no pull request has been verified by anything except someone running that
command locally. Assume nothing on `main` was checked by a machine.

---

## 3. The double-entry ledger is in REPORT mode — it records, it does not refuse

This is the subtlest thing in the codebase and the easiest to misread as finished.

**What is authoritative today:** `wallets.balance`, a numeric column. Every debit and credit takes
`SELECT id FROM wallets WHERE id = $1 FOR UPDATE` (`storage.ts:555` in `debitWallet`, `:647` in
`creditWallet`) and then performs a **conditional UPDATE** carrying its guards in SQL, not in JavaScript:

```sql
WHERE id = … AND balance >= <amt>::numeric AND <amt>::numeric > 0
```

That `> 0` predicate is there because of a real finding recorded in the comment above it: `balance =
balance - (-500)` is a *credit* and passes `balance >= amount`. The guard has to be in the same
statement. There is a DB `CHECK` (`wallets_balance_is_a_sane_amount`) behind it.

**What is not authoritative:** the double-entry journal is an *additive mirror*, deliberately forbidden
from failing a money path. The constraint that would make it authoritative — "a customer balance cannot
change without a matching journal entry" — exists as a deferred constraint trigger
(`wallets_match_journal`, `migrate_ledger_authority.ts:130-136`) but runs in **REPORT** mode:

```
mode text NOT NULL DEFAULT 'REPORT' CHECK (mode IN ('REPORT','ENFORCE'))   -- :8
```

In `ENFORCE` it raises and the transaction aborts. In `REPORT` it writes a row to
`ledger_authority_violation` and returns `NULL` — the comment says the constraint "must be
observationally invisible to a money path" (`:88-92`). `ledgerVerifySweep.ts:44-58` states the
consequence exactly: *"in REPORT mode the offending transaction COMMITTED, so a specific write moved
customer money without journalling it."*

**Nothing in the product promotes the mode.** I grepped: the only `UPDATE ledger_authority_config SET
mode` statements are in two test files. Promotion is a manual SQL statement.

Two things to know before you flip it:

- It changes **two** behaviours at once. `ledger_assert_not_negative()` reads the same flag, so any
  negative `liability:wallet:N` position also starts refusing.
- Non-NGN wallets are skipped by the check entirely (`:49-54`), so card-currency wallets have no such
  guard in either mode.

**Before promoting to ENFORCE, these must all be true and stay true:**

| Check | Why |
|---|---|
| `ledger_authority_violation` empty | Each row is a balance change with no journal entry. Note the table is self-clearing when a wallet later agrees, so a transient divergence can vanish before anyone reads it. |
| `ledger_skipped_transactions` empty | Especially `no_wallet_attribution` — the poster's own comment calls it "the most serious of the skips: an amount moved and the journal cannot say whose". |
| No negative `liability:wallet:N` | ENFORCE turns these into hard refusals too. |
| Every live txn type has a `ledger_posting_rules` row | Otherwise the counterparty silently becomes `suspense:unmapped`, which is *balanced* and therefore invisible to the trial balance. |

Until then: the journal can understate or overstate the liability and the only signal is a
`ledger_authority_violation` row plus a `critical` sweep alert on a 30-minute in-process timer.

---

## 4. PulsePay's naira liability is never compared to the cash actually held at 9PSB

`ledgerVerify.ts:142-175` (`psbFloatPosition`) computes the internal position — float, customer
liabilities, payouts in flight, and a `backingShortfallMinor`. Then it returns, in its own words:

```
providerBalanceMinor: null,
providerBalanceStatus: "UNAVAILABLE_NO_PROVIDER_ENDPOINT",
reconciled: false,
reason: "… the float ↔ 9PSB link is NOT PROVEN."
```

There is no 9PSB pooled-float balance endpoint in this codebase. So if customers were credited for money
that never actually landed in the float, the journal would still be internally consistent and nothing
would notice.

**What to do:** get a balance or statement endpoint from 9PSB and wire it into `psbFloatPosition`, or
put a daily human reconciliation against a 9PSB statement into the operations routine and treat it as a
launch requirement. This is the largest unproven link in the system.

Note `float_alert_threshold_usd` is the **card provider (USD)** float alarm, not this.

---

## 5. Money in: detection of "never credited" is manual and opt-in

Inbound 9PSB webhooks are well defended. Three independent idempotency layers:

1. A mutex — `webhook_logs` unique on `(provider, event_ref)`.
2. `creditNoteTag()` written into `transactions.note`, backed by the partial unique index
   `uniq_transactions_credit_marker` (`migrate_wallet_integrity.ts:56-68`). This is the DB-level
   exactly-once for inbound credits.
3. `creditWallet`'s own locked conditional UPDATE.

The log line you will see a lot — `Released mutex … NOT credited. A provider retry can now reprocess
it` — is deliberate and correct. `failed` is non-terminal and the ref is renamed to `released:<ts>:<ref>`
so the provider's retry can get through. The docblock explains the bug it fixed: the old behaviour
answered retries with "duplicate, success" and **silently dropped the money**. Double-credit risk on that
path is low because the credit is last and independently guarded. The real exposure is **never-credit if
the provider stops retrying**, which is what `webhookQueueReplayer.ts` covers.

Two alarms matter, and both are **console warnings only** (`routes.ts:17303-17335`):

- `countUnrecoveredWebhooks()` — exhausted provider retries *and* automatic replay, never credited.
  "Manual reconciliation required."
- `countStalledWebhooks()` — "Automatic recovery is NOT progressing."

**The gap:** `reconcileInboundFunding()` (`inbound/fundingReconciler.ts:38`) is the thing that asks 9PSB
what credits *they* think they sent and finds the ones with no ledger row. **It is on no timer.** Its
only callers are two admin routes (`routes.ts:11784`, `:18816`), it looks back 2 days, and it caps at 500
accounts. Put it on a schedule and route its findings somewhere a human reads.

**`inbound_credit_quarantine`** is the suspense register for provider-confirmed money that cannot be
attributed to a wallet. Nothing drains it automatically — `GET /api/admin/credit-quarantine` and
`.../:id/resolve` are human endpoints, and boot logs a warning with the held total. Someone must own this
queue daily. (Unconfirmed amounts are deliberately *not* quarantined — recording unconfirmed money as a
liability would be an invention.)

---

## 6. Money out: a customer can be debited and not automatically refunded

The debit happens first, then the payout, and the row sits `pending`.
`startTransferReconciliation()` (`routes.ts:17471-17578`) runs every 5 minutes and requeries 9PSB (TSQ)
for transfers older than 10 minutes:

- `SUCCESS` → completed.
- `FAILED` / `REVERSED` → **`autoReverseFailedTransfer` returns the money automatically**
  (`storage.ts:1591`). Its docblock records why it had to exist: every failure route previously ended at
  `flagTransferForRefund`, which moves no money, so the customer waited "however long until a person
  looks at the admin panel".
- **Still `PENDING`, or the requery throws → nothing is reversed.** At 60 minutes it raises a
  `transfer_stuck_pending` security event saying *"Do NOT refund unless the provider confirms it failed
  — the funds may still be in flight."*

That last case is correct behaviour (refunding an in-flight transfer double-pays) but it means a real
customer can be out of pocket indefinitely, and **the escalation goes to `security_events` and the
console, not to anyone's inbox.** Wire those events to a channel someone watches.

Two smaller things:

- The stuck-transfer de-duplication is an **in-memory `Set`** (`routes.ts:~17556`), so a restart re-alerts.
- `flagTransferForRefund` moves no money; only `approveTransferRefund` credits, and it enforces approver
  ≠ requester inside the transaction. The refund credit row is linked by a **UNIQUE**
  `refund_transaction_id`, so a double refund is refused by the database. The comment explains why prose
  notes were not enough: two transfers of ₦1,050 on one wallet 23 ms apart produced a false "double
  refund" reading when matching on amount and time.

---

## 7. The database guards may not actually be installed. Check.

`migrate_wallet_integrity.ts` adds five constraints plus a unique index that matter a great deal:

- `bank_transfers_status_is_known` — because every stuck-transfer query filters on `status='pending'`, so
  a row with any other value is "invisible to the reconciler, the requery job and the pending queue at
  once — a debited customer nothing will ever look at again" (`:28-36`).
- `bank_transfers_refund_status_is_known` — an unexpected value makes a refund **permanently
  unapprovable** while the endpoint returns a plausible 409.
- `transactions_amount_is_positive` — a negative amount inverts a debit into a credit.
- `uniq_transactions_credit_marker` — the exactly-once index for inbound credits.

**The catch:** they are added `NOT VALID`, and the migration **skips adding a constraint entirely if any
pre-existing row violates it** (`:141-152`), logging `NOT adding <name>: N pre-existing row(s) violate
it`. Same for the unique index — if duplicate credit markers already exist it is not created, and logs
*"That is a wallet credited twice for one payment."* And `app.ts` wraps the whole migration in a
`try/catch` that only logs, noting the money columns would then be "unguarded at the database level".

**So on a database that has ever held bad rows, these protections can be silently absent.** Verify
directly on production:

```sql
SELECT conname, convalidated FROM pg_constraint
 WHERE conname IN ('bank_transfers_status_is_known','bank_transfers_refund_status_is_known',
                   'transactions_amount_is_positive','wallets_balance_is_a_sane_amount');
SELECT indexname FROM pg_indexes WHERE indexname IN
  ('uniq_transactions_credit_marker','uniq_bill_refund_ref');
```

If any are missing: fix the offending rows, redeploy, and confirm again. Then `VALIDATE CONSTRAINT` them.

---

## 8. Every scheduled job is an in-process timer. Run exactly one instance.

There is no external scheduler, no queue worker, no cron entry, and **no leader election or advisory lock
around any job**. Everything is `setInterval` inside the API server — twelve via `scheduleCronJob` in
`app.ts` (push/email outbox drains, card KYC sync, vault auto-fund at 5 min, and more) plus about ten raw
timers in `routes.ts`, including the drift sweeps (30 min), the ledger verification sweep (30 min), the
webhook queue replayer, a nightly 23:59 reconciliation report, and the pending-transfer reconciler
(5 min).

What saves you under multiple instances is per-row idempotency rather than design: `FOR UPDATE SKIP
LOCKED` claim queues, `ledger_post_pair`'s `ON CONFLICT (ref) DO NOTHING`, the `REFUND-<id>` unique
index, `creditNoteTag` + its unique index, and the `(provider, event_ref)` mutex. Jobs *without* a claim
— `reconcileInboundFunding`, the drift sweeps, the ledger sweep, the nightly report — will duplicate
findings and provider API calls. That is noise and rate limits, not double-spend.

**Practically:** scale to one instance until you add an advisory-lock or leader guard. Also note
`scheduleCronJob` wraps each run in a 60-second timeout that *abandons* the promise and swallows errors
(`cron-utils.ts`), so a job that consistently exceeds 60s fails quietly.

---

## 9. Before you point anything at production

Run the dry run. It evaluates the **real** provider guards against `PROVIDER_ENV=live` without calling
any provider or touching the database, and exits non-zero if anything would refuse:

```bash
# The script lives in the api-server package, so run it from there:
cd artifacts/api-server
railway run --service PulsePay -- pnpm run go-live:dry-run
```

From `docs/go-live-checklist.md`, the items that can cost money or credibility:

1. **Manual balance adjustment has had dual control and the finance-role gate removed.** Creating money
   by hand is the highest-risk action in the product. Restore `isFinanceAdminMiddleware` +
   `dualControl(DUAL_CONTROL_ACTIONS.USER_BALANCE_ADJUST)` on `PATCH /api/admin/users/:userId/balance`
   **and grant `is_finance_admin` to two admin accounts** — the reason it was removed is that no account
   held the role, so the gate was a wall rather than a control. The `fourEyes.ts` policy entry is still
   there.
2. **Webhook source-IP allowlist is off** — the checklist calls it "a pre-production blocker". Inbound
   webhooks are authenticated by Basic auth alone. Set `WEBHOOK_ALLOWED_IPS` *then*
   `WEBHOOK_IP_ALLOWLIST_ENABLED` (the middleware fails closed with a 503 if the flag is on and the list
   is empty). 9PSB must also whitelist PulsePay's egress IP on their side.
3. **`SWERV_BASE_URL` unset defaults to the sandbox with no warning anywhere.** Live keys plus an unset
   base URL issues customers cards that look real and can never transact. Swerv is currently on
   `sk_dev_…` keys, so neither card funding nor the freeze cycle is proven — sandbox accepts a freeze and
   never applies it.
4. **`VTPASS_BASE_URL` unset defaults to the sandbox**, where prices are fiction (DStv ₦7,900 vs ₦19,000
   live) and the bill-price guard compares the two.
5. **`FLW_SECRET_HASH`** — without it Flutterwave webhooks cannot be authenticated and are rejected, so
   card funding never settles. `startup-validation.ts` warns but only `process.exit(1)`s on *critical*
   misses, and only when `NODE_ENV=production`.
6. **`sandboxPhoneOtpActive` is true** — phone OTP must be real at launch.
7. **Rotate the leaked credentials**: `EXPO_TOKEN`, the Railway project token, and the Swerv business id
   and secret key. The Expo token is in this session's transcript; rotate it at expo.dev.

---

## 10. Deployment and release mechanics

- **Server:** Railway deploys from `main`. Migrations run **on boot** from `app.ts`, several inside
  `try/catch` blocks that only log — so a failed migration does not stop the server starting. Read the
  boot logs after every deploy.
- **Mobile:** OTA via `artifacts/pulsepay-mobile`, `pnpm ota "message"`, publishing to both `preview`
  (side-loaded APKs) and `production`. It is **Android-only** on purpose. Runtime version is currently
  `1.0.0(22)`; an OTA only reaches devices on the same runtime, so a native change needs a new build, not
  an OTA. Two launches to apply. Verify with **Settings → Connection check** in the app.
- **iOS has never had a real build.** The only one ever made was an iOS *simulator* build on the
  `development` channel, so iOS OTAs have reached zero devices. The code is platform-clean (all
  `Platform.OS` branches are cosmetic) but iOS is unproven end to end.
- **Branch policy in practice:** recent work was committed directly to `main` at the owner's instruction.
  With CI dead there is no automated check on either path, so `pnpm run verify` before every push is the
  only real gate.

---

## 11. Things that are true and surprising

Worth knowing so you do not "fix" them:

- **A Vault pays no interest.** `vault_savings.interest_rate` exists, is written as `0.00`, and nothing
  ever accrues or credits it. There is no accrual job. The 2.5% early-break fee and the 30-minute
  cancellable payout hold **are** real (`vault/policy.ts`, `vault/payoutPolicy.ts`).
- **The name on a card cannot be changed.** The card provider's only update call takes an email and a
  phone number. An approved name change reaches the profile, the wallet name, the QR settlement record
  and other customers' saved beneficiary lists — but an existing card keeps its embossed name until it is
  replaced. The confirmation email says so.
- **The wallet account name belongs to 9PSB**, held as `PP / SURNAME FIRST MIDDLE`. `walletAccountName()`
  in `src/walletAccountName.ts` is the single definition of that format, used both when a wallet is opened
  and when a name change is approved. Add Money shows the provider's values verbatim, because that is
  what a sender at another bank sees on a name enquiry.
- **Approval of a name change is blocked** unless a live 9PSB name enquiry confirms the new name, or an
  admin overrides with a written, audited reason. That is intentional: the operating rule is that 9PSB
  approve first.
- **Support escalation is assistant-led only.** There is no customer-facing "talk to a human" button; the
  AI decides, via a `[HANDOVER]` sentinel. `/api/support/chat/sessions/:id/request-agent` deliberately
  returns 409 and never escalates.
- **`qr_merchants.name` is intentionally stale** after a rename. The payer sees 9PSB's own copy through
  the QR decode, so updating ours would hide the mismatch rather than fix it. Re-registration is the only
  real remedy.
- `cash:operating:bank` is *expected* to trend negative — nothing debits it. See its note in
  `CORE_ACCOUNTS`.

---

## 12. The order I would do it in

1. Fund GitHub Actions so CI can run at all. Nothing else you do is protected until this is true.
2. Run the ledger concurrency gate against real Postgres and make it a release gate (§1).
3. Verify the database constraints and indexes actually exist in production (§7).
4. Restore dual control on manual balance adjustment, and grant the finance role (§9.1).
5. Turn on the webhook IP allowlist, in the right order (§9.2).
6. Point `SWERV_BASE_URL`, `VTPASS_BASE_URL` at production; set `FLW_SECRET_HASH`; turn off sandbox phone
   OTP; run `go-live:dry-run` until it exits zero (§9).
7. Rotate the leaked credentials (§9.7).
8. Route `security_events` — especially `transfer_stuck_pending`, `BALANCE_WITHOUT_JOURNAL`,
   `inbound_credit_quarantined`, the unrecovered-webhook counters and `STORED_ABOVE_PROVIDER` drift — to
   somewhere a human is paged (§5, §6).
9. Put `reconcileInboundFunding` on a timer and give the quarantine queue a daily owner (§5).
10. Decide the 9PSB float reconciliation: an endpoint, or a daily manual check. Do not launch without one
    of the two (§4).
11. Only then consider promoting the ledger to `ENFORCE`, with the four preconditions met (§3).
12. Keep to one server instance until a leader guard exists (§8).

---

## 13. What I could not verify

Stated plainly so you do not inherit false confidence:

- I never ran the ledger concurrency gate — no Postgres in this sandbox. Its 44 assertions are described
  from `verify.sh` and the harness, not from a passing run.
- I never executed anything against a real 9PSB, Swerv, VTpass or Flutterwave endpoint. All provider
  behaviour here is from code, recorded sandbox responses and the docs in `docs/provider-specs`.
- I have not seen production data. Every claim about what the database currently contains — violation
  rows, skipped transactions, whether constraints installed — needs checking on the real database.
- Whether Railway runs any external scheduler was not verified beyond the absence of cron entries in the
  code.
- The iOS build path is untested end to end.

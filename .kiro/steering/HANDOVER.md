# Handover — PulsePay, 9 September 2026

Written for whoever picks this up next. Read §1 and §2 before touching anything.

**State at handover:** `main` = `198efd72`, working tree clean, production running `198efd7`.
PRs #468–#475 all merged and deployed. `PROVIDER_ENV` is unset ⇒ **sandbox**. Nothing is live.

---

## 1. Do these first

### 1.1 Rotate two leaked credentials

Both were pasted into a chat transcript and must be treated as compromised:

- **Railway project token** for project `artistic-spirit`. It grants read access to every production
  environment variable, including `DATABASE_URL` and every provider secret.
- **Expo token** used for OTA publishing. It authenticates as "Kiro (robot)", which is why recent OTA
  entries are attributed that way rather than to a person.

Ask the user for fresh values. Do not put either in a file that gets committed.

### 1.2 One customer is owed money right now

**₦1,050 is debited and stuck** — transaction `146`, wallet `9`, user `Godson Chukwuemeka`, 9 Sep 17:08.
It will **not** self-heal: the reconciler deliberately never auto-refunds a transfer it cannot prove
failed. It needs a manual refund. Cause is §3.1.

---

## 2. Access and tooling

### 2.1 Environment

```bash
export PATH="/root/.nvm/versions/node/v22.23.2/bin:$PATH"   # every shell, or node is not found
```

Repo: `/projects/sandbox/PulsePay` (pnpm monorepo). Node 22.23.2, pnpm 10.34.5.

### 2.2 Railway (needs the rotated token)

```
projectId      7f57d4cd-8fe1-450d-bf1a-6d3a59b12d81
serviceId      ab6b5c84-cab4-40d8-9bd1-29f4dc709ff8
environmentId  0d5159dd-9743-42fb-adf6-1d846c913b43   (production)
```

No `railway` CLI is installed; use the GraphQL API directly.

**Read the environment variables** (this is how you get `DATABASE_URL` and the provider keys):

```bash
curl -s -X POST https://backboard.railway.com/graphql/v2 \
  -H "Content-Type: application/json" -H "Project-Access-Token: $RAILWAY_TOKEN" \
  -d '{"query":"query { variables(projectId: \"7f57d4cd-…\", environmentId: \"0d5159dd-…\", serviceId: \"ab6b5c84-…\") }"}' \
  > /projects/sandbox/railway-vars.json
chmod 600 /projects/sandbox/railway-vars.json
```

**Never print a secret value into the transcript.** Print names, URL hosts, and value *lengths* only.
Everything below reads credentials out of that file rather than taking them on a command line.

**Read application logs** — this is how the card-balance and stuck-transfer causes were finally found,
and it is far faster than guessing:

```bash
# list deployments; note that logs live per-deployment and old ones are pruned
-d '{"query":"query { deployments(input: {projectId: \"…\", serviceId: \"…\", environmentId: \"…\"}, first: 10) { edges { node { id status createdAt } } } }"}'
# then, WITHOUT a `limit` argument — passing one returns "Error in limit - Invalid input"
-d '{"query":"query { deploymentLogs(deploymentId: \"<id>\") { timestamp message } }"}'
```

Two traps: a deployment's logs begin when its **container** starts, not when it was created, so an
event at 15:02 may belong to the *previous* deployment. And Railway assigns batch timestamps, so
several lines can share a millisecond — do not infer ordering from them.

### 2.3 Production database (read-only)

AWS RDS, publicly reachable, so you can connect straight from the sandbox. Pattern used throughout:

```js
import pg from "/projects/sandbox/PulsePay/node_modules/.pnpm/pg@8.22.0/node_modules/pg/lib/index.js";
const vars = JSON.parse(readFileSync("/projects/sandbox/railway-vars.json","utf8")).data.variables;
const c = new pg.Client({ connectionString: vars.DATABASE_URL, ssl: { rejectUnauthorized: false } });
```

**Keep every query a SELECT.** The helpers written for this work guard on
`/^\s*(select|with)\b/i` and throw otherwise. Keep that.

### 2.4 Probing the providers directly

This is what turned three wrong guesses into evidence. Do it before believing any code reading.

**9PSB WAaS** (`PSB_BASE_URL` = `http://102.216.128.75:9090`, sandbox, plaintext):

```
POST {base}/waas/api/v1/authenticate   {username,password,clientId,clientSecret} → {accessToken}
POST {base}/waas/api/v1/wallet_enquiry        {accountNo}      ← accountNo, NOT accountNumber
POST {base}/waas/api/v1/wallet_transactions   {accountNumber}  ← accountNumber, NOT accountNo
POST {base}/waas/api/v1/credit/transfer       {accountNo,narration,totalAmount,transactionId,merchant}
POST {base}/waas/api/v1/wallet_other_banks    {customer:{account:{bank,name,number,senderaccountnumber,sendername}},order,transaction,merchant,transactionType}
```

The two endpoints genuinely disagree about the parameter name. Both were verified by trying each.

Sandbox float account with money: **`1100011303`** (~₦31bn of play money). Customer NUBANs are all 0.

**Swerv** (`sandbox.swervpay.co/api/v1`): `POST /auth` with
`Basic base64(SWERV_BUSINESS_ID:SWERV_SECRET_KEY)` → `{access_token}`, then `Bearer`.
`GET /cards/{id}`, `GET /cards/{id}/transactions`. The live host `api.swervpay.co` **rejects these
credentials** — they are sandbox-only.

---

## 3. What is left to fix, in the order I would do it

### 3.1 Every external bank transfer is failing, and the customer is debited — URGENT

**Evidence** (production logs, 9 Sep 17:08):

```
[Transfer] Disbursement error: name is required
[Slow] POST /api/transfers/external took 1048ms (status 200)
```

**Cause:** `artifacts/api-server/src/psb-transfers.ts:96-104` calls `waas.walletToOtherBank({...})`
and passes `senderName: "PulsePay"` but **never passes `destinationAccountName`**.
`walletToOtherBank` declares it optional and defaults it to `""` (`psb-waas.ts:~812`), and 9PSB
rejects the request with `name is required`.

The name *is* available — `POST /api/transfers/resolve-account` succeeded 38 seconds earlier and
`psb-transfers.ts:74` returns an `accountName`. It simply is not threaded through.

**Consequences, all three of which need fixing:**

1. The wallet is debited (₦9,652.50 → ₦8,602.50) and the transfer never reaches 9PSB.
2. The route answers **HTTP 200** and emails the customer "Transfer Initiated".
3. `requery_attempts` stays 0 and a requery can never resolve it, because 9PSB has no record of
   `PP-XFER-3` — the request was refused before the transaction existed. The reconciler escalates to
   admins after `ESCALATE_MINUTES` and, correctly, never auto-refunds.

**Fix:** thread the resolved account name into the disbursement; make the route return an error when
the disbursement errored; and add a test that a disbursement without a beneficiary name is refused
**before** the wallet is debited. Verified by probe: my own manual `wallet_other_banks` call with
`name: 'PULSEPAY/LORD XALLY'` succeeded (`responseCode 00`), which is what isolates the missing field
as the cause.

### 3.2 `PP-XFER-<n>` is a sequential provider reference

`gateway_transaction_reference` on transfer `146` is `PP-XFER-3`, built from the `bank_transfers.id`
auto-increment — `admin/transactionTrace.ts:104` calls it "the deterministic `PP-XFER-<id>` shape".

Three problems: it publishes transaction volume to the recipient ("3rd transfer ever"); it is
enumerable; and it is sent to 9PSB as `transactionId`, which is **their idempotency and requery key**,
so a low-entropy value restorable from a backup risks a new transfer being treated as a duplicate.

There is also **no unique index** on `gateway_transaction_reference` for transfers — only the partial
`uniq_bill_refund_ref` for `bill_refund`.

The codebase already makes this exact argument in `admin/staffId.ts` about staff IDs ("a sequence
publishes facts nobody asked it to publish") and fixed it there. Cite that when fixing this.

### 3.3 The card balance can drift above the issuer's — needs a decision first

**This is what the customer meant by "$2 taken for a $1 withdrawal", and it is not a double debit.**

Proven from our own database:

```
15:01:27.432  card.updated webhook set balance := 3.52   (Swerv's authoritative figure)
15:02:12.520  virtual_cards row read:      balance  = 4.93   ← +1.41, no ledger row
```

The customer saw the inflated 4.93; the withdrawal's next `card.updated` snapped it back to Swerv's
2.52, so the visible drop was ~$2.41 for a $1 withdrawal.

**Root cause:** three writers touch `virtual_cards.balance`, and mixing relative and absolute writes
is unsound in both directions (double-count if the increment lands after the set, silent loss if
before):

| Writer | Operation |
|---|---|
| funding route `routes.ts:13000` | `balance = balance + amountUsd` — relative |
| `card.transaction` webhook `swervWebhook.ts:934` | `balance = GREATEST(0, balance + delta)` — relative |
| `card.updated` webhook `swervWebhook.ts:637` | `balance = <issuer figure>` — absolute |

Ruled out: the funding route's indeterminate branch (it `return`s before the increment — verified at
`routes.ts:12920-12940`), and the freeze path (`cards/lifecycle.ts` writes no balance). **I could not
prove which statement wrote 4.93.** Pull the logs for 15:01:20–15:02:20 from deployment
`0d257c22-7087-4f09-b570-6b9abb061c73` and instrument every balance write.

**Recommended direction, but confirm with the user first:** make the issuer authoritative — remove
both relative increments, always set the balance from Swerv's figure, keep the ledger row atomic.
That makes the class of bug impossible rather than unlikely.

**Ship first, needs no decision:** a drift detector comparing our stored balance against Swerv's on
each sweep and alarming on divergence. It would have caught this in under an hour instead of four
rounds of investigation.

### 3.4 `card_funding_indeterminate` has no reconciler

The funding route correctly keeps the debit and refuses to credit when the issuer outcome is unknown,
and raises a `critical` security event (`routes.ts:12921`). **Nothing ever resolves it.** The
customer's ₦2,000 funding on 9 Sep is still recorded as "outcome UNKNOWN"; a webhook happened to
settle it, but no code verified that, closed the alert, or would have noticed if the webhook had not
arrived. Same shape as the card-withdrawal gap fixed in #468/#470 — model the fix on
`cards/withdrawalReconciler.ts`.

### 3.5 A live crash, firing repeatedly

```
unhandled failure: TypeError: (intermediate value) is not iterable
    at routes.ts:26884
```

`sql.join(filters, …)` in the admin fraud-alerts query, when `filters` is not iterable. Seen twice in
one minute on 9 Sep.

### 3.6 The FX rates are inverted, in the customer's favour

```
fx_base_rate            1400   → funding costs ₦1,421/$   (+1.5% markup)
fx_withdrawal_base_rate 1500   → withdrawal pays ₦1,477.50/$ (−1.5%)
```

A round trip returns **₦56.50 more per dollar than it cost**, so fund-then-withdraw is risk-free
profit and a loss for PulsePay at scale. **This is a pricing decision, not a bug fix** — get the
intended numbers from the user before changing `card_settings`.

### 3.7 The inbound-funding reconciler shipped in #475 is inert — correct the doc

`docs/psb-inbound-funding-certification.md` presents `wallet_transactions` as a working basis for
reconciliation. **It is not, in this sandbox.** Verified: after moving real money into NUBAN
`1100095030` (balance `0 → ₦277.42`), that endpoint still returns
`{"responseCode":"00","successful":true,"message":[]}` — an empty list. The parameter name was ruled
out (`accountNumber` is correct; `accountNo` returns 400).

So the reconciler cannot detect the discrepancy it was built to detect. **₦277.42 is deliberately left
sitting in that NUBAN as a standing failing test** — any reconciler worth having must find it. Update
the certification doc to say so.

### 3.8 Blocked on the user / 9PSB

Ask 9PSB to:

1. **Register `https://pulsepay.com.ng/api/webhooks/psb`** as the sandbox notification URL for the
   sandbox client id. This is the real blocker for certification. Our endpoint is proven correct and
   reachable: `GET /api/webhooks/psb/ping` → 200, unauthenticated POST → 401, bad-auth POST → 401,
   and **both probes were written to `webhook_logs` as `rejected_bad_auth`**. Two successful sandbox
   credits produced **zero** webhook deliveries, which only a missing callback registration explains.
2. Confirm which events the sandbox emits, and whether a merchant-initiated `credit/transfer` notifies
   at all or only a genuine third-party NIP inflow.
3. Confirm whether `wallet_transactions` is functional in sandbox or is a stub.

### 3.9 Smaller open items

- **`PinPad` was deliberately not converted** in #469. It is a hidden `TextInput` used by
  `app/(auth)/pin-setup.tsx` and the card-PIN chooser — for *setting* a PIN, not authorising money —
  and its docblock records that a previous conversion was "reverted on instruction". The user has not
  answered whether to convert it.
- **Swerv card freeze can never succeed.** `POST /cards/{id}/freeze` returns "Card frozen is
  processing" and the card stays `{"status":"ACTIVE","freeze":false}` — verified against the provider
  after six attempts. Our code correctly refuses to display "Frozen". Not fixable by us; a sandbox
  limitation.
- **13 of 33 Swerv webhook events** show a non-`processed` status. Nobody has yet separated
  "intentionally ignored" from "silently dropped" — needs the per-row `process_status` breakdown.
- **Currency is unvalidated for 9PSB inflows** (hardcoded/defaulted to NGN in `PsbInboundWebhook.ts`).
  Flutterwave's provider does refuse non-NGN.
- **No durable payload for inbound webhooks.** `webhook_logs` has no payload column and
  `webhook_queue.payload` is trimmed to four fields, with **nothing consuming the table**. This blocks
  retry, dead-letter and replay entirely. Model the fix on `card_webhook_events`, which stores
  `raw_payload jsonb` and works.

---

## 4. Build, test, ship

### 4.1 The gate — run it before every commit

```bash
cd /projects/sandbox/PulsePay && pnpm run verify
```

Typecheck → lint → **8000+ tests** → production bundle. Takes ~170s. Do not push without it.

### 4.2 Commits, PRs, merges

Author every commit as the user:

```bash
git commit -F /projects/sandbox/msg.txt \
  --author="Emmy Nice <141426658+EmmNice@users.noreply.github.com>"
```

`gh pr create` **never works here** (GraphQL-backed). Use REST:

```bash
gh api repos/EmmNice/PulsePay/pulls -f title="…" -f body="$(cat body.md)" \
  -f head="<branch>" -f base="main" --jq '.number, .html_url'
```

Merge with a merge commit re-authored as the user, then push:

```bash
git checkout main && git pull --ff-only origin main
git merge --no-ff <branch> -m "Merge pull request #N from EmmNice/<branch>" -m "<subject>"
git commit --amend --no-edit --author="Emmy Nice <141426658+EmmNice@users.noreply.github.com>"
git push origin main
gh api repos/EmmNice/PulsePay/commits/main --jq '.author.login'   # expect: EmmNice
```

Railway auto-deploys `main`. Confirm with `curl -s https://pulsepay.com.ng/api/health` until `commit`
matches — it takes 2–4 minutes.

### 4.3 OTA update (mobile JS/copy changes)

Any change under `artifacts/pulsepay-mobile/` needs an OTA or it never reaches the phone.

```bash
export EXPO_TOKEN=<rotated token>
cd /projects/sandbox/PulsePay/artifacts/pulsepay-mobile
EAS_NO_VCS=1 npx --yes eas-cli@latest update \
  --branch preview --platform android \
  --message "<what changed, in the customer's terms>" --non-interactive
```

- Channel **`preview`**, runtime **`1.0.0(22)`** — must match the installed build or the phone ignores it.
- `eas.json` also defines `development` and `production` channels; the user's device is on `preview`.
- Verify: `EAS_NO_VCS=1 npx eas-cli@latest update:list --branch preview --limit 3`
- Recent OTAs: `85d062f3`, `5add1a31`.

**An OTA only applies when the app decides to reload.** #466 made updates apply when the app-lock is
already due on return from background, reusing `shouldLockAfterBackground`. Before that, the user
reported "none of the fixes have reached the phone" for hours because it only applied on a cold start.

### 4.4 Native build (only when native code or SDK changes)

```bash
cd /projects/sandbox/PulsePay/artifacts/pulsepay-mobile
pnpm run eas:android              # preview profile
pnpm run eas:android:production   # production profile
pnpm run prebuild:android         # expo prebuild --no-install
```

JS-only changes never need this — use an OTA.

### 4.5 Rendering mobile UI without a device

There is a working SSR harness for judging layout:

```bash
cd artifacts/pulsepay-mobile
../pulsepay-web/node_modules/.bin/vite build --config .harness/vite.config.ts
HARNESS_SCENE=pin-scrollview HARNESS_WIDTH=800 node .harness/dist/ssr.mjs
bash .harness/build-measure-pin.sh
cp .harness/dist/measure-pin.mjs /projects/sandbox/.kiro/artifacts/screenshots/
# then run it through the Playwright snippet runner's `filename` option
```

Scenes: `pin-gate`, `pin-payment`, `pin-compare`, `pin-scrollview`, `schedule`, `automate-banner`,
`schedule-result`. **Two rendering artefacts are expected and are not defects:** everything is washed
pink (light-theme colour resolution) and every icon draws as a dashed placeholder (the vector-icons
shim). Say so when showing a render, or the user will report them as bugs.

**Keep harness scenes honest.** A scene that omits a prop the real screen passes will show a defect
that does not exist — or hide one that does. That happened with `onBack`.

---

## 5. Established facts — do not re-investigate these

Each cost real effort to establish.

1. **All three money providers are on sandbox.** Swerv (`SWERV_BASE_URL` unset → sandbox default, and
   the credentials are sandbox-only — the live host rejects them), 9PSB (`PSB_BASE_URL` = a hardcoded
   `SANDBOX_HOST_MARKER` IP over plaintext HTTP), VTPass (`VTPASS_BASE_URL` unset → sandbox default).
2. **No real customer money has ever moved.** Every credit is internally created ("System Adjustment",
   "Admin credit", "Reversal Settlement") or an internal user-to-user transfer matched by its own
   debit. Every `gateway_transaction_reference` on those rows is empty. The single outbound
   `bank_transfer` (₦1,010, 28 June) has a matching reversal. 6 wallets hold ₦62,425.30, all test
   credit.
3. **The card ledger reconciles exactly with Swerv.** 2 completed withdrawals of $0.995 for 2
   `CONFIRMED` rows carrying the same provider transaction ids; balances agree. There is no double
   debit at the provider. `total_funded` 4.52 = 1.00 + 0.70 + 1.41 + 1.41.
4. **37 bill refunds totalling ₦65,431 against 21 completed vends** — the sandbox cannot vend. Not a
   routing bug.
5. **9PSB charges ₦10 on `credit/transfer`** (₦137.42 sent, ₦127.42 landed) and nothing on the NIP leg.
6. Reliability infrastructure that **already exists and works** — do not rebuild: `card_webhook_events`
   (durable inbox, `event_key` UNIQUE, `raw_payload jsonb`), `idempotency_keys` (UNIQUE
   `(user_id, scope, request_key)` with response replay), provider-scoped UNIQUE indexes on
   `card_withdrawals`, `uniq_transactions_credit_marker`, the 15-minute card-withdrawal reconciler,
   `admin/transactionTrace.ts`, and webhook signature rejection (proven by `rejected_bad_auth` rows).
7. **The inbound 9PSB webhook amount is never trusted** — every credit is re-confirmed server-to-server
   via `notification_requery`, with no `?? evt.amount` fallback. That is correct; leave it.

---

## 6. Traps in this environment

These each cost time or damage.

1. **Tool calls in one block can execute out of order.** Never write a commit-message file in the same
   block as the `git commit` that reads it. This caused an `--amend` to fold unrelated files into an
   already-pushed merge. Recovered with `git reset --soft origin/main` and a fresh branch — no
   force-push. Sequence anything order-dependent into separate blocks.
2. **Never `git checkout --` a file holding uncommitted work.** A mutation-testing script used it to
   undo each mutation and **destroyed an entire change set on its first iteration**. It printed the
   evidence (`git status` showing the source files clean) and that was misread as success. Commit
   first, or restore from private file copies. Scripts should refuse to run on a dirty tree.
3. **`/tmp` is not shared between `execute_bash` calls.** Write to `/projects/sandbox/`.
4. **`vitest` strips types, so `tsc` catches test-harness type errors the suite passes.** Run both.
5. **Source-scanning tests must strip comments** (`codeOnly()`), or a docblock explaining a rule
   registers as a violation of it. This bit three times.
6. **`--reporter=basic` was removed in vitest 4** and exits 0 on the startup crash. A harness that
   grepped output reported fifteen assertions as "not biting" when nothing had run. Check the exit
   code **and** require a real `Tests …` summary line.
7. **Mutation-test every assertion.** Several written this session did not bite: a debit-precedence
   test used a field the function does not inspect; `/<PinKeypad/` was satisfied by `<PinKeypadXX`; an
   assertion anchored to `indexOf('const handleKey')` returned `-1` after that function was deleted,
   making `slice(-1)` pass unconditionally.
8. **Pure logic must not live in a module that imports `../db`** — it throws at import time without
   `DATABASE_URL`, so the logic cannot be unit-tested. Two modules were extracted for exactly this
   reason: `cards/issuerLedgerMatch.ts` and `inbound/psbLedgerEntry.ts`. Follow that pattern.
9. **Two repo conventions will fail your build if you ignore them:**
   `src/__tests__/admin-wiring-audit.test.ts` fails if a new admin endpoint has no console caller (add
   the UI, or add it to `OPS_ONLY` with a reason), and `no-vendor-names-in-ui.test.ts` forbids naming a
   provider in rendered copy — admin-only screens go in `ADMIN_ONLY_FILES` **with a written reason**.
10. **`gh pr create` and other GraphQL-backed `gh pr`/`gh issue` subcommands always fail.** Use
    `gh api` REST endpoints.

---

## 7. How the user wants to work

Worth reading; it shaped everything above.

- **Sandbox first, always.** They pushed back hard on my suggestion to get live credentials in order to
  test, and they were right: *"we cannot continue making real financial transactions simply to discover
  implementation bugs."* Prove it in sandbox, then one small controlled live transaction.
- **Evidence, not assertions.** Label findings `CODE VERIFIED`, `SANDBOX VERIFIED`, `PRODUCTION
  VERIFIED`. Never present sandbox verification as production verification. If a sandbox limitation
  blocks a test, document the limitation rather than fabricating a payload.
- **Do not fabricate provider traffic.** When asked to test inbound funding they specifically wanted
  real sandbox rails, not a hand-written webhook body. `psbWebhookSimulator.ts` deliberately builds no
  credit payload — its own tests assert "money is not simulatable, by construction".
- **Stop and report architectural decisions** rather than guessing. Three items above (§3.3 balance
  ownership, §3.6 FX pricing, and the Swerv/VTPass fail-closed switch) are deliberately unshipped for
  this reason.
- **Own mistakes explicitly.** I gave three wrong explanations for the "$2 withdrawal" before finding
  the real cause, and said so each time. That was better received than confidence would have been.
- Everything user-facing is judged on the phone. Copy matters: no jargon, no invented timeframes, lead
  with what is already true, never hand the customer a job.

---

## 8. What was shipped this session

| PR | What |
|---|---|
| #468 | Settle a card withdrawal when the provider returned no transaction id — added `category` to the DTO and tier-2 category matching |
| #469 | One PIN keypad app-wide: circular keys, weighted haptics, native-driver error shake, shared header with an iOS back arrow. Deleted `CheckoutSheet`'s private keypad and 10 orphaned styles. Found and fixed: the shake fired once per session (keyed on a constant message), and `PinStepUp` could lock a customer out on a second wrong PIN |
| #470 | Stopped card-withdrawal holds stacking (an unresolved withdrawal now blocks a new one), and added a per-withdrawal "ask the provider what happened" admin view |
| #471 | Readiness could not see an **unset** provider URL, so a deployment on sandbox reported itself configured. Also found VTPass was never checked at all |
| #472 | Rewrote the freeze wording; corrected an audit trail that recorded `POST /cards/{id}/block` — an endpoint the issuer 404s |
| #473 | `PROVIDER_ENV` declares sandbox vs live, so going live is a key swap and a live declaration served by a sandbox host **fails closed** |
| #474 | The withdrawal statement named the internal card id (`···6qzz`) while funding used the real last four (`···6637`) — one card reading as two |
| #475 | 9PSB inbound funding reconciliation (detection only) + fixed the receipt log's blind spot for 9PSB's LONG payload shape |

Also written: `docs/integration-reliability-audit.md`, `docs/provider-readiness-matrix.md`,
`docs/psb-inbound-funding-certification.md` (needs the correction in §3.7).

**Current classification: 9PSB inbound funding is NOT READY** — not yet *Sandbox Verified*, because
the one test that matters (a real inbound credit travelling the full path) cannot be run until 9PSB
registers the callback URL.

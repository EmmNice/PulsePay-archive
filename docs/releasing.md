# Releasing — how a change reaches production

Written for whoever ships next. Read §1 before anything else: **three deployments come out of
this one repository and only two of them are automatic.**

For *what* to check before going live, see `docs/go-live-checklist.md`. This file is only about
how to land a change.

---

## 1. The three deployment targets

| Target | Domain | How it deploys | Automatic? |
|---|---|---|---|
| API + customer web | `pulsepay.com.ng` | Railway, from `main` (`railway.toml`) | **Yes** |
| Admin console | `admin.pulsepay.com.ng` | Vercel, `APP_TARGET=admin` (`vercel.json`) | **Yes** |
| Mobile app | Android handsets | `eas update` — a command someone must run | **No** |

The trap is the third row. Merging to `main` deploys the server and both web bundles and
**changes nothing on a phone**. Mobile work sits invisible until an OTA is published. This has
previously stranded several merged PRs at once. Publish the OTA in the same sitting as the merge.

See `docs/deployments.md` for why the customer and admin bundles are separate builds and why
`APP_TARGET` is committed inline rather than set in a hosting dashboard.

---

## 2. The gate

```bash
pnpm run verify        # from the repo root
```

Eight stages, roughly 155 seconds: lockfile, typecheck (libraries then every app), lint, tests,
then a mobile bundle check. **This is the only gate** — GitHub Actions is not running. Nothing
merges without it passing in full.

Two things that catch people out:

- After editing the database schema, build the library first or the api-server typecheck reads a
  stale declaration:
  ```bash
  cd lib/db && npx tsc -b
  ```
- The mobile bundle stage exports a real Hermes bundle. It is slow but it is the only thing that
  proves the app still builds, so do not skip it by running the test suites directly.

---

## 3. Landing a change

Never commit to `main`. Branch, PR, merge.

```bash
git checkout -b <type>/<short-name>

# Write the commit message to a file FIRST, in its own step. See §6 on ordering.
git add <specific files>          # not -A
git commit -F ../commit-msg.txt          # kept OUTSIDE the repo so it is never staged
git push -u origin <branch>
```

Open the PR with the REST API. `gh pr create` and the other `gh pr` / `gh issue` subcommands are
GraphQL-backed and fail in this environment:

```bash
gh api repos/EmmNice/PulsePay/pulls \
  -f title="..." -f head="<branch>" -f base="main" \
  -f body="$(cat ../commit-msg.txt)" --jq '.number, .html_url'
```

Merge it, allowing a moment for the PR to become mergeable:

```bash
sleep 35
gh api -X PUT repos/EmmNice/PulsePay/pulls/<N>/merge -f merge_method=merge --jq '.merged, .sha'
```

Then sync and confirm the tree is clean:

```bash
git checkout main && git pull && git log --oneline -1 && git status --short
```

Reads from GitHub also go through `gh api` — issues, PR comments, and `gh run view --log-failed`
for CI logs.

---

## 4. Rolling out card-funding identity safely

This migration has two deliberately separate phases. Railway runs **prepare** from the built,
standalone CLI as `preDeployCommand`, before the new server starts and while the currently deployed
instances are still available:

```bash
node --enable-source-maps artifacts/api-server/dist/migrate_card_transaction_identity.mjs prepare
```

Prepare adds the typed funding columns, builds the compatibility unique index concurrently, and
installs the legacy webhook gate. New API startup performs **read-only verification only**; it never
runs prepare or repairs this schema.

After the new deployment is healthy, verify `/api/health` reports the new commit and confirm Railway
has drained **every** old instance. Only then run the explicit post-drain phase:

```bash
node --enable-source-maps artifacts/api-server/dist/migrate_card_transaction_identity.mjs finalize
```

Do **not** add finalize to `railway.toml`, chain it after prepare, or run it merely because the new
healthcheck passed. An old instance may still be serving during a rolling deployment. The legacy
webhook gate must remain until those old writers are gone; finalize only removes that temporary gate.
If drain status is uncertain, leave the gate installed and finalize later.

---

## 4a. Closing a `card_funding_reconciliation` row that has no provider transaction id

A row in `MANUAL_REVIEW`, `NEEDS_REVIEW` or `PENDING` with `provider_transaction_id IS NULL` will
never be resolved by the sweep. `verifyWithIssuer` returns `UNKNOWN` for it deliberately: without
the issuer's own transaction id there is nothing to match on, and matching on amount, time or
`provider_reference` is how the wrong movement gets settled. A person closes it.

**The statuses, and which of them a sweep can claim.** `PENDING` and `NEEDS_REVIEW` are the
sweepable pair — the reconciler selects `status IN ('PENDING','NEEDS_REVIEW')`. `MANUAL_REVIEW` is
outside that list on purpose and is the status **every `operation_kind = 'CARD_REFUND'` row is
written in**. The kind filter alone would not be enough during a rolling deploy: the previous
release's sweep is still serving, it has no `operation_kind` predicate, it still accepts a
`provider_reference` match, and a row becomes due sixty seconds after it is created — so an old
instance could have pushed "your card has been funded" for a refund the customer never asked for, or
set `REFUND_REQUIRED` for naira nobody debited. A status no sweep selects removes that possibility
from every release at once, rather than relying on the drain finishing first. These rows are still
returned by `GET /api/admin/cards/reconciliation` (no status filter) and sort with the rows needing
attention, so they are reviewed on the reconciliation screen like any other.

**How to resolve one.** Get the issuer's statement for `card_id` around `created_at` and decide
from the issuer's record alone whether a credit of `amount` `currency` exists on that card.

- It exists → set `status = 'RESOLVED'`, `resolved_by`, `resolved_at` and a `resolution_note`
  naming the issuer record you matched. If the credit's real transaction id is now known, record
  it, and let the balance arrive from the issuer's own `card.updated` / `card.transaction`
  webhook — never write `virtual_cards.balance` by hand.
- It does not exist, and `operation_kind = 'CUSTOMER_FUNDING'` → the customer's naira is owed
  back. Move it through the normal approved-refund path, not with an ad-hoc credit;
  `wallet_transaction_id` names the debit to return.

**FX revenue is booked at resolution, not before.** A `CUSTOMER_FUNDING` row carries
`pending_fx_spread_ngn`: the naira spread the conversion earned that was deliberately *not*
written to `platform_revenue`, because the funding route returns before that write when the
issuer supplies no transaction id. Revenue is only recognised once the movement is confirmed, so
book that figure as an `fx_spread` row when — and only when — you resolve the row as settled. It
is null for an NGN card, which crosses no currency.

**Never retry an `operation_kind = 'CARD_REFUND'` row.** It records an administrator's refund of a
card charge that the issuer reported as settled without naming it. The original charge in
`card_transactions` (`source_card_transaction_id`) is still claimed — `reversed_at` /
`reversed_by` are set — and that claim is the only thing preventing the same money being refunded
twice. Do not clear it because the issuer says the credit settled: that is exactly the case the
claim exists for. These rows are excluded from the sweep for the same reason — by `operation_kind`
and by being born in `MANUAL_REVIEW` — and they have no naira leg, so `amount_ngn` is null and there
is no wallet refund to consider.

**A `CARD_REFUND` row and its ledger observation are written separately, and either can be missing.**
The observation in `card_transactions` (`observation_card_transaction_id`, PENDING, no transaction id,
no balance applied) is committed FIRST, in its own transaction, then the queue row. They are
deliberately not atomic: the queue row needs columns from a migration that `app.ts` catches and boots
past, and sharing one transaction meant a missing column discarded the observation too. So if you are
holding a `card_funding_indeterminate` alert from `cards/cardRefund` and cannot find the queue row,
the alert itself carries the whole receipt — that is by design, and the observation may still exist.
The outcome is the same either way: no balance was applied and the source charge is still claimed.

**`provider_reference` is evidence, never a conclusion.** It is kept so a human can find the
movement in the issuer's records. It is not unique to one issuer event, is never used as an
idempotency key, and must never be treated as proof that a funding settled.

**Known follow-ups, deliberately not built yet.** Each is a real gap and none is a blocker for the
above:

- the admin reconciliation panel shows no columns for `observation_card_transaction_id`,
  `source_card_transaction_id`, `requested_by` or `pending_fx_spread_ngn` — the values are in the
  payload and read from SQL for now;
- `pending_fx_spread_ngn` has no reader and no booking flow; the figure is parked and booked by hand
  as described above;
- an unidentified funding webhook still withholds its `card_balance` snapshot, unchanged;
- a no-ID observation is not auto-linked to a later webhook that carries the real transaction id; a
  person makes that link when closing the row.

---

## 5. Confirming the server actually rolled

`/api/health` reports the commit it is running, which is the only trustworthy signal:

```bash
curl -s https://pulsepay.com.ng/api/health
# {"status":"ok","commit":"adb8617","branch":"main","uptimeSeconds":25}
```

Poll roughly every 30 seconds; a deploy usually lands within two or three minutes. The server
starts listening immediately while migrations run behind it and answers 503 until they finish,
which is why `healthcheckTimeout` is 300 seconds. A newly added migration makes boot longer.

To confirm a **web** change specifically, the commit is baked into the bundle:

```bash
JS=$(curl -s https://pulsepay.com.ng/ | grep -oE 'index-[A-Za-z0-9_-]+\.js' | head -1)
curl -s "https://pulsepay.com.ng/assets/$JS" | grep -o '"adb8617"'
```

The web app is code-split, so a feature string will usually be in a lazy chunk rather than the
entry bundle — grep the chunk (`VirtualCards-*.js`, `KYC-*.js`) if you are checking for one.

---

## 6. Publishing the mobile OTA

```bash
export EXPO_TOKEN=<token>          # see §8
cd artifacts/pulsepay-mobile
EAS_NO_VCS=1 npx --yes eas-cli@latest update \
  --branch preview --platform android \
  --message "<what changed, in the customer's terms>" --non-interactive
```

Tell the customer to **fully close and reopen the app twice**. `checkAutomatically` is `ON_LOAD`,
so the first launch downloads the update and the second runs it.

### The runtime has to match, and this is easy to get wrong

`app.json` sets `runtimeVersion: { policy: "nativeVersion" }`, so the runtime is the app version
plus the Android `versionCode` — currently **`1.0.0(22)`**. An update is only delivered to an
installed build whose runtime is *exactly* that string.

So if `versionCode` is bumped in `app.json` without a new native build being installed, every
subsequent OTA publishes to a runtime no handset has, and the app silently reports no updates.
Check before assuming an OTA landed:

```bash
# What the channel is serving, and to which runtime
npx eas-cli@latest channel:view preview --non-interactive --json
```

Note that EAS `build:list` only shows **cloud** builds. Recent versionCodes (21, 22) were built
locally, so they will not appear there — absence from that list does not mean the build does not
exist. The app also has a **Diagnostics screen showing the running bundle's publish date and id**,
which is the fastest way to confirm what a specific handset is actually running.

---

## 7. Ordering hazards that have caused real bugs

**Never write a file in the same batch as a command that reads it.** Independent operations can
be issued in parallel and complete in any order. Writing `commit-msg.txt` alongside `git commit`
has produced commits carrying the *previous* message. Write the file, then commit as a separate
step.

**Do not use shell text tools to edit source.** A `sed` run racing an editor write has silently
reverted changes. Use the editing tools.

**`/tmp` may not persist between shell invocations.** Put scratch files in a directory
outside the repository, so they can never be staged by accident.

**A failing pre-commit hook means a new commit, not `--amend`.** Fix, re-stage, commit again.

---

## 8. Credentials and environment

Secrets are not recorded here. The names to look for:

- `EXPO_TOKEN` — publishing OTAs.
- `RAILWAY_TOKEN` — `railway run` against the **live production database**. Read-only queries are
  a legitimate diagnostic tool; treat any write as a migration and review it as one.
- `git` and `gh` are pre-authenticated in the sandbox; do not modify git config or remotes.

Two environment variables **default to sandbox and warn about nothing**, which has already caused
a misdiagnosis:

- `VTPASS_BASE_URL` unset → VTpass **sandbox** (bills: airtime, data, cable, electricity)
- `SWERV_BASE_URL` unset → Swerv **sandbox** (cards)

Confirm which environment a provider is pointed at *before* concluding that a failed vend was the
customer's fault. See `docs/go-live-checklist.md`.

---

## 8. Running a diagnostic query against production

Read-only investigation is often faster than reading code, and the ledger is the source of truth:

```bash
export RAILWAY_TOKEN=<token>
cd artifacts/api-server
npx --yes @railway/cli@latest run --service <service-id> -- \
  ../../scripts/node_modules/.bin/tsx scripts/tmp-<name>.ts
```

Conventions that keep this safe and tidy:

- Name the script `tmp-*` and **delete it before committing**.
- Introspect `information_schema.columns` first. Column names are frequently not what the ORM
  model suggests, and a wrong guess wastes a full round trip.
- Print the state before and after any write, in the same script.
- Key an `UPDATE` on the value you expect to replace, so it cannot touch a row twice or a row you
  did not mean.

---

## 9. Before saying a change is done

- `pnpm run verify` passed **in full**, after the last edit. Re-run it if anything changed since.
- Merged to `main`, and `git status` is clean.
- `/api/health` reports the new commit.
- The OTA is published, if any mobile file changed.
- The claim has been checked against what the customer will actually see. A route can be correct
  and still unreachable: several changes have shipped invisibly because the account testing them
  was already verified, already held a card, or held no card of the scheme involved.

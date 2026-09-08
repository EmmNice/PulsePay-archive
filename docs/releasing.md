# Releasing — how a change reaches production

Written for whoever ships next, agent or engineer. Read §1 before anything else: **three
deployments come out of this one repository and only two of them are automatic.**

For *what* to build next, see `HANDOVER.md` §0a. This file is only about how to land it.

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
git commit -F /projects/sandbox/commit-msg.txt
git push -u origin <branch>
```

Open the PR with the REST API. `gh pr create` and the other `gh pr` / `gh issue` subcommands are
GraphQL-backed and fail in this environment:

```bash
gh api repos/EmmNice/PulsePay/pulls \
  -f title="..." -f head="<branch>" -f base="main" \
  -f body="$(cat /projects/sandbox/commit-msg.txt)" --jq '.number, .html_url'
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

## 4. Confirming the server actually rolled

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

## 5. Publishing the mobile OTA

```bash
export EXPO_TOKEN=<token>          # see §7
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

## 6. Ordering hazards that have caused real bugs

**Never write a file in the same batch as a command that reads it.** Independent operations can
be issued in parallel and complete in any order. Writing `commit-msg.txt` alongside `git commit`
has produced commits carrying the *previous* message. Write the file, then commit as a separate
step.

**Do not use shell text tools to edit source.** A `sed` run racing an editor write has silently
reverted changes. Use the editing tools.

**`/tmp` does not persist between shell invocations.** Put scratch files under
`/projects/sandbox/`.

**A failing pre-commit hook means a new commit, not `--amend`.** Fix, re-stage, commit again.

---

## 7. Credentials and environment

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
customer's fault. See `HANDOVER.md` §0a item 1.

---

## 8. Running a diagnostic query against production

Read-only investigation is often faster than reading code, and the ledger is the source of truth:

```bash
export RAILWAY_TOKEN=<token>
cd artifacts/api-server
npx --yes @railway/cli@latest run --service <service-id> -- \
  /projects/sandbox/PulsePay/scripts/node_modules/.bin/tsx scripts/tmp-<name>.ts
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

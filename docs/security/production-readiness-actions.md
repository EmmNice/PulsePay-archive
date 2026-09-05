# Production configuration and CI — verified state, and what needs a human

Written 2026-09-05, closing items 8 and 10 of the security review. Both are verification
items rather than code changes, so the deliverable is evidence plus the exact actions
nobody but the account owner can take.

Everything below was measured, not inferred. Where I could not measure something, that is
stated as a gap rather than filled with a guess.

---

## Item 8 — `NODE_ENV` and fail-closed secrets: **verified correct in production**

Measured against the live deployment via `GET /api/diag/readiness`, which is deliberately
public and returns booleans only. Response captured 2026-09-05, from
`deployment.commit 7efa6e67`, `branch main`:

```json
"nodeEnv": "\"production\"",
"nodeEnvNormalised": "production",
"nodeEnvHasStrayWhitespace": false
```

`nodeEnv` is JSON-stringified in that report on purpose, so the surrounding quotes are the
report's, not the value's. The literal value is exactly `production` — no trailing space,
no casing difference.

**This matters because it has been wrong before.** `readiness.ts` carries a dedicated
`nodeEnvHasStrayWhitespace` field precisely because the live value was once `"production "`.
Express compares `NODE_ENV` against the literal string without trimming, so that single
character put the framework in development mode. It is not wrong today, and
`railway.toml`'s `[deploy.env] NODE_ENV = "production"` is what keeps the declared and
inferred values in agreement.

**No action required.** Two supporting notes:

- The stack-trace disclosure this variable used to gate is no longer dependent on it.
  `terminalErrorHandler` (added in `95e296a`) answers every pre-handler rejection as JSON
  with no stack regardless of what `NODE_ENV` says, so a future regression of the variable
  cannot reopen that leak. Measurements are in
  `artifacts/api-server/src/__tests__/request-rejection-disclosure.test.ts`.
- `kycEncryption: { configured: true }` confirms `KYC_ENCRYPTION_KEY` is set, which is what
  the fail-closed paths depend on: `encryptPii`/`decryptPii` throw in production without it,
  the card PCI migration refuses to serve, and the new date-of-birth migration refuses to
  run rather than encrypt with a development key.

### One thing to read carefully before treating it as an outage

The same response says `"ready": false` while also saying `"blockingCount": 0`. Those are
not in conflict. `ready` is computed as `missing.length === 0` (`readiness.ts:365`) — it
means "everything is configured", including the optional things. The three entries in
`missing` are all `blocking: false`:

| Missing | Variable | Consequence |
|---|---|---|
| `sms` | `TERMII_API_KEY` | All SMS, including OTP, is silently skipped |
| `androidAppLinks` | `ANDROID_APP_CERT_FINGERPRINTS` | `assetlinks.json` 404s, so Android App Links never verify |
| `appleUniversalLinks` | `APPLE_APP_TEAM_ID` | `apple-app-site-association` 404s, same for iOS |

So `ready: false` currently means "three optional integrations are unconfigured", not
"unsafe to serve". `blockingCount` is the field to alert on.

The `sms` gap has a direct product consequence worth stating plainly: with no SMS provider,
`sandboxPhoneOtpActive` is `true` on production, so phone verification accepts a fixed code
rather than a real SMS. That is intentional and self-disarming — setting `TERMII_API_KEY`
closes it automatically — but until then, phone ownership is not actually being proven at
signup.

### Open operational question, pre-existing and deliberate

The readiness report also carries:

```
"providerUrlWarnings": ["PSB_BASE_URL points at what looks like a sandbox or local host"]
```

**This is not a new finding and not a code defect.** `env.ts:225-245` documents that this
exact warning was already observed on live readiness, and that the decision was taken to
warn loudly rather than refuse:

> REFUSED: only values that can never be a real provider in production — localhost and
> 127.0.0.1. […] NOT refused: an IP literal, a plaintext `http://` URL, or a hostname
> containing "sandbox"/"staging"/"uat". Each is very probably wrong, but I cannot verify
> from here which host a given provider serves production from — 9PSB's WaaS is reachable
> on a bare IP and their own documentation uses one as the example. A refusal based on a
> guess would stop every customer transacting.

That reasoning is sound and I have not changed it. But the question it raises is still open,
and only 9PSB can answer it: **is the configured `PSB_BASE_URL` their production host?** If
it is their sandbox, real customer money and identity data are going to a test system that
answers exactly like the live one. Worth one email to confirm.

---

## Item 10 — CI: **not passing, and cannot currently run**

I am not claiming CI is green. It is not, and no workflow run has ever succeeded.

### Evidence

| Measurement | Result |
|---|---|
| Total workflow runs | **581** |
| Successful runs, entire repo history (`?status=success`) | **0** |
| Every run's conclusion | `startup_failure` |
| Every run's `path` | `"BuildFailed"` (not a workflow file path) |
| Every run's `name` | `""` (empty) |
| Every run's `display_title` | `"(Unknown event)"` |
| Jobs created, sampled run `33961009275` | **0** |
| Events firing (last 100 runs) | 51 `push`, 49 `pull_request` |
| `actions/permissions` | `enabled: true, allowed_actions: "all"` |
| `actions/cache/usage` | 0 bytes, 0 caches |

### What that combination means

The triggers are correct — runs are being created on both `push` and `pull_request`, on the
right branch. Actions is **not** disabled at the repository level. But no run has ever
produced a single job, and the cache has never been written, which is consistent with no
job having executed in the repository's history.

`path: "BuildFailed"` with an empty `name` is the decisive detail. `ci.yml` declares
`name: CI`; if GitHub had read the file, the run would carry that name and the real path. A
YAML syntax error also does not look like this — it reports the workflow's actual path along
with an annotation pointing at the offending line. `BuildFailed` with no name means the run
was rejected **before the workflow file was resolved at all**.

I reviewed `ci.yml` structurally as well: `name`, `on` (with `push`/`pull_request` and
`paths-ignore`), `concurrency`, and a single `jobs.verify` with ordered steps. Nothing there
would prevent resolution. (`js-yaml` and `pyyaml` are both unavailable in this sandbox, so
this is a careful read rather than a parser's verdict — worth noting as a limitation.)

That places the cause at the account level, ahead of workflow resolution. On a **private**
repository, where Actions minutes are metered rather than free, the overwhelmingly common
cause is an exhausted included-minutes allowance, a spending limit of `$0`, or no payment
method on file.

**I could not confirm this directly:** the billing endpoint
(`/users/EmmNice/settings/billing/actions`) returns HTTP 403 to the credentials available
here. So the conclusion above is reasoned from the surrounding evidence, not read from the
billing API. It needs eyes on the billing page.

### Exact actions required

1. **Check the allowance.** <https://github.com/settings/billing> → Actions section.
   Compare minutes used against minutes included. A private repo consumes the paid
   allowance; a public one would not.
2. **Check the spending limit.** <https://github.com/settings/billing/spending_limit> — if
   the Actions limit is `$0` (the default), raise it or add a payment method. This is the
   single most likely cause.
3. **Fallback check, if minutes clearly remain.** Repo → Settings → Actions → General →
   confirm "Allow all actions and reusable workflows". The API already reports
   `enabled: true, allowed_actions: all`, so this is unlikely to be it, but it costs a
   glance.
4. **Re-run and confirm.** Push any commit, or open the Actions tab, pick a failed run and
   choose "Re-run all jobs". A working run is recognisable immediately: `path` becomes
   `.github/workflows/ci.yml`, `name` becomes `CI`, and at least one job appears.
5. **Until then, treat CI as unverified.** I ran `pnpm verify` locally on every commit
   instead — the same three gates the workflow runs (typecheck across the workspace, unit
   tests for api-server/web/mobile, and real Vite + Metro/Hermes bundle builds). That is
   genuine evidence the code builds and the tests pass, but it is one machine with a warm
   cache and my own environment. It does not prove the pipeline works, and it does not
   prove a clean-checkout install succeeds.

### Why this is worth fixing rather than living with

`ci.yml`'s own header records what its absence already cost: `security-hardening.test.ts`
pinned that all four bill routes require a transfer PIN server-side, while all four *client*
screens shipped unable to send one — so airtime, data, electricity and cable could not be
paid on either platform. The server half was tested thoroughly; nothing ran the client half
automatically, and nobody found out until a customer reported it.

The workflow also carries the only automated check that the mobile app compiles at all
(Metro + Hermes over the real entry point) and the blocking production dependency audit
(`pnpm audit --prod --audit-level critical`). Both are currently running nowhere.

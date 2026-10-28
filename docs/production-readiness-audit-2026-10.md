# Production readiness audit — October 2026

A pass over the API server, the web and mobile apps, and the release pipeline, looking for
defects not already recorded in `go-live-checklist.md` or `open-items.md`. Items marked
**fixed** were changed in the same pull request as this file. The rest need an owner
decision or access this repository does not have.

## Fixed in this change

| Area | Problem | Fix |
|---|---|---|
| Security | No CSRF protection. Production cookies are `SameSite=None` and `express.urlencoded` is global, so a plain HTML form on any site could POST to cookie-authenticated routes without a PIN (card freeze/archive, profile edit, removing a funding card, logout). | `src/csrfOriginGuard.ts`: refuses POST/PUT/PATCH/DELETE on `/api/` when `Origin` (or `Referer`) names an origin outside the CORS allowlist. Webhooks, bearer requests and requests without either header are exempt. |
| Reliability | No SIGTERM handling, and Railway's default draining period is 0. Every deploy killed in-flight requests (including transfers between debit and provider call) and cron passes mid-batch. | `src/shutdown.ts`: health goes 503, cron stops starting passes, the server stops accepting and lets requests finish, running passes get up to 25s, then the pool closes. `railway.toml` sets `drainingSeconds = 30`. |
| Reliability | Provider calls with no timeout: Termii SMS (on the OTP path), Resend send/inbound/attachments, Expo push, and five raw 9PSB KYC/KYB calls. A stalled socket held the request or the cron lease indefinitely. | `AbortSignal.timeout` on each: 10s SMS/push, 15s Resend API, 30s downloads, 60s 9PSB uploads, 30s 9PSB status. |
| Dependencies | `pnpm audit --prod --audit-level critical` failed (gate 3 of `scripts/verify.sh`): `proxy-addr` GHSA-jqcg-44mw-7w3h via express, `shell-quote` GHSA-pqg4-j6r4-53mv via react-native. | In-range overrides in `pnpm-workspace.yaml`: `proxy-addr ^2.0.8`, `shell-quote ^1.11.0`. |
| Rate limits | `PATCH /api/auth/password` (current-password guessing), `POST /api/transfers/verify-account` (returns the holder's name, unlike its sibling `resolve-account`) and `POST /api/wallet/fund-card/verify` had only the general 120/min limiter. | `authLimiter`, `accountLookupLimiter` and `financialLimiter` respectively. |
| Release | `ota-update.yml` interpolated the free-text `message` input straight into a shell step holding `EXPO_TOKEN`, and could publish a production OTA from any branch. | Inputs passed through `env`; production channel refuses non-`main` refs and runs in the `production` GitHub environment. |
| Release | `ci.yml`, `mobile-build.yml` and `ota-update.yml` ran with the repository's default token permissions. | `permissions: contents: read`. |
| Auth (non-production) | Without `SESSION_SECRET`, `resolveSessionSecret()` generated a new key per call, and `bearerSessionShim` calls it per request, so every mobile request was unauthenticated on such deployments. | One ephemeral key per process. Production still refuses to start without a secret. |

## Needs the owner

### Railway stops reading `railway.toml` on 2026-12-01 — about five weeks out

Railway has deprecated Config as Code (`railway.toml` / `railway.json`) in favour of
Infrastructure as Code (`.railway/railway.ts`, applied with the Railway CLI). Existing files
[stop being read on 2026-12-01](https://docs.railway.com/infrastructure-as-code). After that
date this service loses, silently, everything `railway.toml` sets:

- the build command, including `APP_TARGET=customer` (see the 2026-08-16 portal-swap incident);
- the `preDeployCommand` card-identity migration;
- `NODE_ENV=production`, which `dbConfig.ts`, `startup-validation.ts` and `readiness.ts` read literally;
- the `/api/health` healthcheck and its 300s timeout;
- the new `drainingSeconds`.

Migrate before then with `railway config pull` (imports current settings into
`.railway/railway.ts`), check `railway config plan` shows no changes, then remove
`railway.toml`. This needs the Railway CLI linked to the project, so it cannot be done from
this repository alone.

### Decisions with trade-offs

- **TLS pinning is off in every build.** `lib/appHardening.ts` pins only when
  `EXPO_PUBLIC_SSL_PINNING` is set, and no `eas.json` profile or the OTA workflow sets it.
  Turning it on is the right end state, but a wrong hash bricks networking for every
  installed app until a store update. Check the five SPKI hashes against the live
  `pulsepay.com.ng` chain, ship to `preview` first, then add it to `production`.
- **iOS `buildNumber` is fixed at `"1"`** (`app.json`, `appVersionSource: local`,
  `autoIncrement: false`). The second App Store Connect upload of 1.0.0 will be rejected.
  Bump it alongside Android `versionCode`, or move to remote versioning after checking the
  effect on the `nativeVersion` runtime policy.
- **No screenshot protection** on card details, PIN entry or statements
  (`expo-screen-capture` is not installed).
- **No database statement or idle-in-transaction timeout** (`src/db.ts`). A stuck query
  holding a wallet row lock keeps its pool slot (max 10 per replica) indefinitely. Adding
  `statement_timeout` needs migrations and the statement worker exempted first.
- **About fifteen background jobs use bare `setInterval`**, not `scheduleJob`'s DB lease, so
  each replica runs them. The money-moving ones claim rows before acting, so this is not a
  double-credit risk, but with more than one replica, alerts (including "PulsePay is DOWN")
  and provider requery traffic multiply. Matters only once the service scales past one
  replica.
- **`uncaughtException` keeps the process alive.** Node documents process state as undefined
  after one. Consider marking health failed and calling the graceful shutdown so Railway
  restarts the container.
- **`/api/diag/readiness` is public.** It returns no secrets or customer data, but it does
  expose provider health, failure messages, recent bill-vend timing, the commit SHA and which
  security variables are missing. Operators use it, so restricting it is a workflow change.

### Settings outside the repository

- **GitHub → Settings → Environments → `production`**: add required reviewers. The OTA
  workflow now targets that environment, and until reviewers exist it does not wait.
- **Firebase Android key** (`google-services.json`, project `pulsepay-9b2e2`): restrict it in
  Google Cloud Console to package `ng.com.pulsepay.app` plus the signing SHA-1, and to the FCM
  APIs.
- **Vercel admin origin**: `vercel.json` sets only cache headers. CSP and HSTS come from the
  Cloudflare `_headers` file, which Vercel ignores. If Vercel still serves the admin console,
  confirm headers are set in its dashboard, or retire it in favour of Cloudflare.

## Checked and found sound

Route guard coverage (every route has an auth guard or is deliberately public); webhook
authentication (constant-time, raw-body signatures, idempotent inserts); every `sql.raw`
interpolates only server-controlled values; CORS is an exact allowlist; cookie flags; Postgres-backed rate
limiter store shared across replicas; pino redacts auth headers and no logger call writes a
PIN, BVN, NIN, PAN or OTP; card-funding credits deduplicate on `uniq_transactions_credit_marker`;
external transfers hold ambiguous outcomes as pending rather than refunding; the error handler
returns no stack traces; mobile tokens live in the secure store with no AsyncStorage
fallback; no cleartext-traffic exceptions; no credentials in tracked files apart from the
Firebase client key above.

69 **high** advisories remain in the production dependency tree, mostly via
`expo → @expo/cli`. The verify gate deliberately fails only on critical; see the note in
`.github/workflows/ci.yml`.

# Railway setup — PulsePay Payment Collection

**What must be created in Railway, exactly.** Payment Collection goes into its **own Railway project**,
entirely separate from the PulsePay consumer project. Nothing in the consumer project is modified.

**No infrastructure has been created.** This is the plan, awaiting your approval. The repository now
contains the build configuration (verified — see §8), but Railway itself is untouched.

> **One decision blocks step 2:** the PostgreSQL architecture. See
> `DATABASE-ARCHITECTURE-DECISION.md`. Everything else here is independent of that outcome.

---

## 1. Create one new Railway project

| | |
|---|---|
| Project name | `pulsepay-collect` (suggested) |
| Repository | the same GitHub repo — a monorepo can back services in several projects |
| Environments | `production`, plus `staging` if you want one. Each gets its own variables and private network |

**Do not add any service to the existing PulsePay project, and do not edit `railway.toml` or
`vercel.json`.** Those belong to the consumer product. A test (`product-separation.test.ts`) fails the
build if a Collect reference appears in either.

---

## 2. Services to create — four, plus the database decision

All four are deployed from the same repository, each with its **own Dockerfile path** and its **own
watch paths**, so a change to one does not redeploy the others. Config-as-code lives beside each app;
note that Railway requires an **absolute repository path** for it and does *not* resolve it relative to
a service's root directory ([Railway: Config as Code](https://docs.railway.com/config-as-code),
[Monorepo](https://docs.railway.app/deployments/monorepo)).

| # | Service | Config file to set | Dockerfile | Health check |
|---|---|---|---|---|
| 1 | `collect-api` | `/artifacts/collect-api/railway.json` | `artifacts/collect-api/Dockerfile` | `/v1/ready` |
| 2 | `collect-merchant` | `/artifacts/collect-merchant/railway.json` | `artifacts/collect-merchant/Dockerfile` | `/health` |
| 3 | `collect-checkout` | `/artifacts/collect-checkout/railway.json` | `artifacts/collect-checkout/Dockerfile` | `/health` |
| 4 | `collect-admin` | `/artifacts/collect-admin/railway.json` | `artifacts/collect-admin/Dockerfile` | `/health` |

Leave each service's **root directory unset**: the Dockerfiles build from the repository root because
this is a pnpm workspace and the frontends depend on the `@workspace/collect-ui` package.

**PostgreSQL: do not create it yet.** Which instance Collect uses is the open decision in
`DATABASE-ARCHITECTURE-DECISION.md`.

If you approve **Option A** (recommended), add a PostgreSQL service to *this* project and Collect
reaches it privately. If you approve **Option B**, no database service is created here, but enabling
the consumer database's TCP proxy is required — which is a consumer-infrastructure change needing its
own approval.

---

## 3. Domains

Four distinct origins. The admin console must not share a registrable domain with any customer-facing
surface.

| Service | Suggested domain | Notes |
|---|---|---|
| `collect-api` | `api.collect.pulsepay.com.ng` | Public. Must be HTTPS |
| `collect-merchant` | `dashboard.collect.pulsepay.com.ng` | Merchant staff |
| `collect-checkout` | `pay.pulsepay.com.ng` | **The one surface the public loads.** Short and trustworthy — a payer reads this URL |
| `collect-admin` | `admin.collect.pulsepay.com.ng` | Platform staff. **Restrict at the network layer** — see §6 |

Railway terminates TLS at its edge, which is why every Caddyfile sets `auto_https off`.

**Cookie note:** with the API and dashboard both under `collect.pulsepay.com.ng` they are same-site, so
`COLLECT_SESSION_COOKIE_SAMESITE=lax` is correct. If you put them on unrelated domains, it must be
`none`, which forces `Secure`. Getting this wrong presents as a login that completes and then
immediately appears signed-out.

---

## 4. Environment variables

Set per service, in the Collect project only. Railway provides `PORT` — never hard-code it.

### 4.1 `collect-api`

**Required**

| Variable | Value / notes |
|---|---|
| `COLLECT_APP_ENV` | `production` (or `sandbox`). Stated explicitly, never inferred |
| `COLLECT_DATABASE_URL` | **The `collect_app` least-privilege role — never the owner.** RLS is not enforced against a superuser, so using the owner here silently disables tenant isolation. Value depends on the pending database decision |
| `COLLECT_API_KEY_PEPPER` | Random ≥32 bytes. Mixed into API-key hashes so a database leak yields no usable credential |
| `COLLECT_ENCRYPTION_KEY` | AES-256 key, 32 bytes as hex or base64. Encrypts MFA secrets and webhook signing secrets; both features return a named 501 without it |
| `COLLECT_CORS_ALLOWED_ORIGINS` | The three frontend origins, comma-separated. **Fails closed** — unset allows no browser origin, so a missing entry looks like a broken login |

**Set for a Railway deployment**

| Variable | Value | Why |
|---|---|---|
| `COLLECT_TRUST_PROXY` | `true` | Railway terminates TLS upstream; without this the HTTPS guard sees plaintext. Only ever `true` behind a proxy you control |
| `COLLECT_REQUIRE_HTTPS` | `true` | Defaults true in production; set explicitly |
| `COLLECT_SESSION_COOKIE_SAMESITE` | `lax` or `none` | Per §3 |

**Optional, with sane defaults**

`COLLECT_RATE_LIMIT_MAX` (300) · `COLLECT_RATE_LIMIT_WINDOW_MS` (60000) ·
`COLLECT_AUTH_RATE_LIMIT_MAX` (60) · `COLLECT_AUTH_RATE_LIMIT_WINDOW_MS` (60000) ·
`COLLECT_MIGRATION_DATABASE_URL` (owner role, used only by the migration step — see §5)

**Flutterwave — all currently blocked upstream** (`FLW-CRED`; see `EXTERNAL-DEPENDENCIES.md`). The
service boots without them and refuses provider calls with a named reason rather than faking one:

`COLLECT_FLW_SECRET_KEY` · `COLLECT_FLW_PUBLIC_KEY` · `COLLECT_FLW_SECRET_HASH` ·
`COLLECT_FLW_BASE_URL` · `COLLECT_FLW_TIMEOUT_MS` · `COLLECT_FLW_MERCHANT_STRUCTURE` ·
`COLLECT_FLW_REFERENCE_PREFIX` · `COLLECT_FLW_EGRESS_MODE` · `COLLECT_FLW_EGRESS_PROXY_URL` ·
`COLLECT_FLW_EGRESS_WHITELISTED` · `COLLECT_VA_MODE`

### 4.2 The three frontends

Each needs exactly one variable, and it is a **build-time** input compiled into the bundle:

| Variable | Value |
|---|---|
| `COLLECT_API_BASE_URL` | `https://api.collect.pulsepay.com.ng` |

Set it as a **build argument / build-time variable**, not a runtime one. Every frontend build **fails**
without it, by design, so a bundle can never ship pointing at the wrong API. There are no secrets in
any frontend build: the dashboard authenticates with an HttpOnly session cookie, checkout sends no
credentials at all, and the admin console has none to send yet.

---

## 5. Migrations

Migrations are **not** run on container start. They need the **owner** role while the service runs as
`collect_app`, and running them on boot would have every replica racing the same DDL.

Run them as a one-off, before the first API deploy and before each deploy that adds a migration:

```bash
COLLECT_APP_ENV=production \
COLLECT_DATABASE_URL="<OWNER role connection string>" \
  pnpm --filter @workspace/collect-api run db:migrate

# then confirm
COLLECT_DATABASE_URL="<OWNER role connection string>" \
  pnpm --filter @workspace/collect-api run db:status
```

The full role-provisioning runbook — creating `collect_app`, revoking what it must not have, and
*verifying* RLS actually holds against it — is `EXTERNAL-DEPENDENCIES.md` → `DB-ROLES`. Do not skip the
verification step: it is the difference between believing tenant isolation works and knowing it.

---

## 6. `collect-admin` needs network-level protection

The admin console has **no application-level authentication**, because the Collection API has no
platform-staff actor to authenticate against (verified: the pipeline's actor union is
`business_user | api_key`). Its seven surfaces declare that they are awaiting a platform-admin API and
display no data.

Until that API exists, treat this service as **network-restricted infrastructure, not an authenticated
application**: put it behind a VPN, an authenticating proxy, or Railway's networking controls. Its
headers (`noindex, nofollow, noarchive`, `no-referrer`, `DENY` framing) are defence-in-depth, not
access control.

---

## 7. Deployment order

1. **Approve the database architecture** (`DATABASE-ARCHITECTURE-DECISION.md`).
2. Create the project and, per that decision, the database.
3. Provision roles and run migrations as the owner (§5).
4. Deploy `collect-api`; confirm `GET /v1/ready` reports healthy.
5. Set each frontend's `COLLECT_API_BASE_URL` and deploy the three SPAs.
6. Attach domains (§3) and confirm `COLLECT_CORS_ALLOWED_ORIGINS` lists all three.
7. Restrict access to `collect-admin` (§6).

Rolling back any Collect service must not touch the consumer product, and vice versa — that is the
point of the separate project.

---

## 8. What has been verified, and what has not

**Verified by building and inspecting the images in this environment:**

- All four images build from the repository root.
- Two real deployment breakers were found and fixed this way rather than on your first deploy:
  1. **Alpine vs glibc.** `pnpm-lock.yaml` was generated on glibc and pins a glibc-specific native
     bundler binary, so an Alpine build died on a missing `@rollup/rollup-linux-x64-musl`. All builder
     stages now use `node:22-bookworm-slim`.
  2. **Stale local build output leaking into the image.** `COPY` takes the build host's working tree,
     so a developer's previous `dist/` was shipped alongside the freshly built one. The Dockerfiles now
     strip inherited `dist/` and `node_modules/` before installing, and the image was re-inspected to
     confirm it contains exactly the one bundle `index.html` references.
- The frontend bundles contain the injected `COLLECT_API_BASE_URL`, confirming the build argument
  takes effect.
- Each Caddyfile is present in its image with all the load-bearing directives.

**Not verified — confirm on first deploy:**

- **No container was run.** This sandbox blocks running containers, so the Caddy configuration was
  reviewed against Railway's own SPA guidance and its presence in the image confirmed, but the
  serving behaviour was not exercised. On first deploy, check: `/health` returns `ok` (not HTML), a
  deep link such as `/payments` returns the app shell, and an `/assets/...` request returns the real
  asset — that last one is the classic `file_server` omission.
- **Railway's per-service config-as-code path.** There are community reports of the field being
  ignored under some builders. If a service ignores its `railway.json`, set the Dockerfile path and
  health check directly in the service settings instead; the outcome is identical.
- Nothing about cost, quotas or region placement.

---

## 9. One prerequisite repo change, recommended before first production deploy

`collect-api` has **no build step** — its start command is `tsx src/main.ts`, and `tsx` is a
devDependency. The image therefore installs devDependencies, which also pulls in `@electric-sql/pglite`
(a WebAssembly Postgres used only by tests) and starts a TypeScript entry point at runtime.

It works, and it is what ships today. It is not what a payments service should run in production: a
larger image, a slower cold start, and test-only code inside a production artifact.

The fix is small — an esbuild bundle to `dist/index.mjs`, exactly as the consumer `api-server` already
does — after which the image installs `--prod` only and starts with plain `node`. **I have not applied
it**, because it changes how the service boots and belongs with your approval of this plan. Say the
word and it is a short, testable change.

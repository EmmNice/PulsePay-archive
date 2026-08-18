# Railway setup — PulsePay Payment Collection

**What must be created in Railway, exactly.** Payment Collection goes into its **own Railway project**,
entirely separate from the PulsePay consumer project. Nothing in the consumer project is modified.

**No infrastructure has been created.** This is the plan. The repository now contains the build
configuration (verified — see §8), but Railway itself is untouched: no project, no services, no
database, no domains, no connection string.

> **Database architecture: decided.** Option A is **approved** — Collect gets its own PostgreSQL
> inside the Collect project, reached over private networking only, with the public TCP proxy
> disabled. The consumer PostgreSQL and its networking are not touched. See
> `DATABASE-ARCHITECTURE-DECISION.md`.
>
> **Creating and deploying is still gated.** The owner approves this Railway configuration and the
> domains in §3 before anything is created.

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

## 2. Services to create — four, plus a PostgreSQL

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

### 2.1 The fifth service: PostgreSQL

| | |
|---|---|
| What | Railway's PostgreSQL template, added to the **Collect** project |
| Reached over | **Private networking only** — the `*.railway.internal` host |
| Public TCP proxy | **Leave disabled.** This is a standing configuration, not a convenience toggle |
| Consumer database | **Not touched.** Not shared, not proxied, not reconfigured |

Two variables come off it, and the distinction between them is the whole security model:

| Variable | Role | Used by |
|---|---|---|
| `COLLECT_DATABASE_URL` | `collect_app`, least privilege | the running service |
| `COLLECT_MIGRATION_DATABASE_URL` | schema **owner** | the migration step only (§5) |

**Never point `COLLECT_DATABASE_URL` at the owner.** Row-level security does not apply to a
superuser even with `FORCE ROW LEVEL SECURITY` set, so that single substitution silently disables
tenant isolation across every merchant. The service refuses to start if its runtime connection is a
superuser, which is a guard, not a licence to be careless.

Provision the roles with the `DB-ROLES` runbook in `EXTERNAL-DEPENDENCIES.md`, and do not skip its
verification step.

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
| `COLLECT_DATABASE_URL` | The **private** connection string for the Collect PostgreSQL (§2.1), as the `collect_app` least-privilege role — **never the owner.** RLS is not enforced against a superuser, so using the owner here silently disables tenant isolation |
| `COLLECT_MIGRATION_DATABASE_URL` | The same database as the schema **owner**. Read only by the migration step (§5), never by the running server |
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
`COLLECT_AUTH_RATE_LIMIT_MAX` (60) · `COLLECT_AUTH_RATE_LIMIT_WINDOW_MS` (60000)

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
any frontend build: the merchant dashboard and the admin console both authenticate with an HttpOnly
session cookie the API sets, and checkout sends no credentials at all. No frontend service needs a
runtime environment variable of any kind.

**The admin origin must appear in `COLLECT_CORS_ALLOWED_ORIGINS`.** The console sends its staff
session cookie on every request, so the API has to both allow the origin and allow credentials — and
`COLLECT_CORS_ALLOWED_ORIGINS` fails closed, so an omitted admin origin presents as a console where
sign-in appears to succeed and every subsequent request fails.

**Cookie note, second time.** With the API on `api.collect.…` and the console on `admin.collect.…`
they share a registrable domain, so those requests are same-site and
`COLLECT_SESSION_COOKIE_SAMESITE=lax` works. Putting the console on an unrelated domain would require
`none`, which forces `Secure` and leans entirely on the Origin check the API performs for every
cookie-authenticated write.

---

## 5. Migrations — they must run *inside* Railway

Two constraints combine here, and together they rule out the obvious approach.

1. Migrations need the **owner** role, while the service runs as `collect_app`. And they must not run
   on container start: every replica would race the same DDL, and the process holding least-privilege
   rights would need owner rights to do it.
2. The database is on **private networking with no public TCP proxy**, so `*.railway.internal` **does
   not resolve from your laptop.** Running migrations from a checkout against production is not
   possible — not awkward, not slow: not possible.

So the migration step runs in the Railway environment, as a **pre-deploy command** on the
`collect-api` service:

```
node dist/db/cli/migrate.js
```

The production image ships the compiled CLI and the SQL files for exactly this reason. It reads
`COLLECT_MIGRATION_DATABASE_URL` (owner) and ignores the runtime connection. To inspect state without
applying anything, the same image has `node dist/db/cli/status.js`.

**Do not enable the TCP proxy to run a migration.** That would expose the database publicly at the
precise moment it is being structurally changed. If you ever need interactive `psql`, treat it as a
deliberate, time-boxed, logged exception.

For local development against a local Postgres, the source scripts remain the convenient path:

```bash
COLLECT_APP_ENV=development \
COLLECT_MIGRATION_DATABASE_URL="postgresql://…localhost…" \
  pnpm --filter @workspace/collect-api run db:migrate
```

The full role-provisioning runbook — creating `collect_app`, revoking what it must not have, and
*verifying* RLS actually holds against it — is `EXTERNAL-DEPENDENCIES.md` → `DB-ROLES`. Do not skip the
verification step: it is the difference between believing tenant isolation works and knowing it.

---

## 6. `collect-admin` is authenticated — and should still be network-restricted

The console now has real application authentication:

- A staff session cookie issued by the Collection API, HttpOnly, with a 30-minute idle clock and an
  8-hour absolute ceiling that renewal cannot extend.
- **A mandatory second factor for every staff role.** A correct password alone yields a session whose
  permission set is empty; it can enrol, confirm, or log out, and nothing else.
- Server-side permission checks on every request, against a matrix held in the database. Nothing the
  browser sends is consulted — a role claimed in a header is ignored, and there is a test for it.
- An Origin check on every cookie-authenticated write, so a cross-site request cannot suspend a
  merchant.

**Restrict it at the network layer anyway.** Authentication makes the console safe to expose; it does
not make exposing it wise. A login form on a public domain is a standing invitation to credential
stuffing against accounts that can suspend a merchant and read every merchant's transactions, and
there is no reason for this origin to be reachable from the open internet. Put it behind a VPN, an
authenticating proxy, or Railway's networking controls **in addition** to its own authentication.

### 6.1 Creating the first staff account

Nobody can sign in until an account exists, and the console cannot create the first one — doing so
requires `admin:staff:write`, and holding that requires being signed in as staff. Break the circle
once, from outside, with the migration credential:

```bash
COLLECT_APP_ENV=production \
COLLECT_MIGRATION_DATABASE_URL="<OWNER role connection string>" \
  pnpm --filter @workspace/collect-api run staff:create -- \
    --email you@pulsepay.com --name "Your Name" --role super_admin
```

It prints a generated one-time password **once**. Hand it over on a channel you trust; it is not
stored in plaintext and cannot be shown again. The account is created active but **not** enrolled in
MFA, so the password alone cannot use the console — which is what makes that hand-off tolerable, and
means the operator running this command cannot later impersonate the account.

Roles: `super_admin`, `operations`, `support`, `finance`, `technical`, `compliance`. Create the
smallest useful set; `support` is read-only by policy and holds no fee, currency or capability access
at all.

---

## 7. Deployment order

0. **Owner approves this configuration and the domains in §3.** Nothing below happens before that.
1. Create the `pulsepay-collect` project (§1). Do not touch the consumer project.
2. Add the PostgreSQL service (§2.1). Confirm its public TCP proxy is **disabled**.
3. Provision `collect_app` and verify RLS holds against it — `DB-ROLES` runbook.
4. Create the `collect-api` service, set its variables (§4.1) including both database URLs, and set
   the pre-deploy command to `node dist/db/cli/migrate.js` (§5).
5. Deploy `collect-api`. Confirm the pre-deploy migration applied all five migrations, then that
   `GET /v1/ready` reports the database healthy.
6. Set each frontend's `COLLECT_API_BASE_URL` as a **build-time** variable and deploy the three SPAs.
7. Attach domains (§3) and confirm `COLLECT_CORS_ALLOWED_ORIGINS` lists all three frontend origins,
   **including the admin console's** — it sends a session cookie and CORS fails closed.
8. Create the first `super_admin` with `staff:create` (§6.1), and enrol its second factor by signing
   in to the console once.
9. Restrict access to `collect-admin` at the network layer (§6).
10. Run the first-deploy checks in §8 — particularly the `/assets/...` one.

Rolling back any Collect service must not touch the consumer product, and vice versa — that is the
point of the separate project.

---

## 8. What has been verified, and what has not

**Verified by building and inspecting the images in this environment:**

- All four images build from the repository root.
- **The compiled `collect-api` actually runs.** Executed directly, it validated configuration, loaded
  `pg` from `node_modules`, and reached the database connection — failing only because no database
  existed at the address given. Since ESM imports resolve before `main()` executes, every module in
  the runtime graph loaded successfully. It was re-confirmed to reach the same point with pglite
  physically deleted, which is what makes the prune safe.
- **The `collect-api` image contents were enumerated, not assumed** (`docker export`, file by file):
  `tsx`, `vitest`, `typescript`, `esbuild` and `@electric-sql/pglite` all absent; `pg`, `bcryptjs`,
  `drizzle-orm`, `zod` present; the entry point, the migration CLI and all five `.sql` files present;
  zero `.ts` sources and zero test files.
- Four real deployment breakers were found and fixed this way rather than on your first deploy. The
  first two are §8's original findings; the last two came out of the build work in §9:
  1. **Alpine vs glibc.** `pnpm-lock.yaml` was generated on glibc and pins a glibc-specific native
     bundler binary, so an Alpine build died on a missing `@rollup/rollup-linux-x64-musl`. All builder
     stages now use `node:22-bookworm-slim`.
  2. **Stale local build output leaking into the image.** `COPY` takes the build host's working tree,
     so a developer's previous `dist/` was shipped alongside the freshly built one. The Dockerfiles now
     strip inherited `dist/` and `node_modules/` before installing, and the image was re-inspected to
     confirm it contains exactly the one bundle `index.html` references.
  3. **A stale `.tsbuildinfo` silently produced an image with no entry point.** `tsc` is incremental,
     so with the build-info file inherited from the build host and `dist/` deleted, it concluded there
     was nothing to do and **exited 0 having emitted nothing**. Caught only because the next `COPY`
     had no directory to copy; on a build host without that file it would have worked, making it the
     kind of defect that appears months later on a different machine.
  4. **`--prod` did not prune the test-only database.** See §9. Found by enumerating the image, not by
     reading the flag's documentation.
- The frontend bundles contain the injected `COLLECT_API_BASE_URL`, confirming the build argument
  takes effect.
- Each Caddyfile is present in its image with all the load-bearing directives.

**Not verified — confirm on first deploy:**

- **No container was run.** This sandbox blocks running containers, so nothing was exercised over
  HTTP. For the frontends, the Caddy configuration was reviewed against Railway's own SPA guidance and
  confirmed present in each image, but not served. On first deploy, check: `/health` returns `ok` (not
  HTML), a deep link such as `/payments` returns the app shell, and an `/assets/...` request returns
  the real asset — that last one is the classic `file_server` omission.
- **`collect-api` reaching a *working* database.** It was proven to boot and attempt a connection, but
  never to complete one, so nothing past the connection — the superuser check, the expiry sweep, the
  webhook dispatcher, `GET /v1/ready` — has been observed running. Confirm `/v1/ready` on first
  deploy.
- **The pre-deploy migration command.** The compiled CLI was run far enough to prove it loads all five
  SQL files from `dist/`, but it has never applied a migration to a real database.
- **Railway's per-service config-as-code path.** There are community reports of the field being
  ignored under some builders. If a service ignores its `railway.json`, set the Dockerfile path and
  health check directly in the service settings instead; the outcome is identical.
- Nothing about cost, quotas or region placement.

---

## 9. The `collect-api` production build — applied

Previously flagged here as a prerequisite and now done. `collect-api` used to start with
`tsx src/main.ts`, which forced devDependencies into the running image and compiled TypeScript at
every cold start. It now compiles (`pnpm --filter @workspace/collect-api run build`) and starts with
plain `node dist/main.js`, from a production-only install.

Measured on the built image: **370 MB → 269 MB**, with `tsx`, `vitest`, `typescript` and
`@electric-sql/pglite` all confirmed absent, and `pg`, `bcryptjs`, `drizzle-orm` and `zod` present.

Three things worth knowing, because each was a real trap:

- **The build is `tsc`, not a bundler, and that is deliberate.** `src/db/migrations/files.ts` finds the
  SQL files by walking three levels up from its own module URL. Because `rootDir` is `src` and
  `outDir` is `dist`, the emitted file sits at the same depth and the path still resolves. A bundle
  flattened to one file resolves it to a directory that does not exist, finds **zero** migrations, and
  reports "already up to date" — a migration step that exits 0 having applied nothing, against a
  payments database. Verified: the compiled loader finds all five migrations.
- **`--prod` did not remove the test database.** `drizzle-orm` takes `@electric-sql/pglite` as an
  optional peer, and this package's devDependency satisfied it, so a production install still
  materialised 26 MB of WebAssembly Postgres. It is now pruned explicitly, in the same layer as the
  install — as a separate layer the image measured exactly the same size, because layers are
  append-only and a deleted file still ships.
- **A stale `.tsbuildinfo` makes `tsc` emit nothing and exit 0.** The Dockerfile strips it along with
  `dist/`. Deleting build output without deleting the build-info that describes it is not a clean
  build, and the failure mode is an image with no entry point and a green build log.

A bundler was tried first and rejected for a second reason: declaring `esbuild` in this package
shifted pnpm's peer-dependency graph and rewrote **every** workspace package's `vitest` resolution in
the lockfile. `tsc` needs no new tooling — `typescript` was already the root devDependency this
package typechecks with, and is now declared here so a filtered install provides it. Lockfile impact:
three lines.

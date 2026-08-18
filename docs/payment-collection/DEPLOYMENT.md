# PulsePay Payment Collection — Deployment

**Payment Collection deploys separately from PulsePay Consumer Banking, in every respect.** Four
artifacts, four deployment targets, four lifecycles. This document is the configuration; the reason
is in §1 and it is not negotiable for convenience.

---

## 1. Why this is not in `railway.toml` or `vercel.json`

Those two files deploy the **consumer** product: `railway.toml` starts
`artifacts/api-server/dist/index.mjs`, and `vercel.json` builds `pulsepay-web` with
`APP_TARGET=admin`. Neither mentions Payment Collection, and neither should.

Appending a Collect service to them would be the cheapest possible change and the wrong one. It
would put two separate operational products behind:

- **one deployment lifecycle** — a consumer release would redeploy the merchant dashboard, and a
  Collect rollback would roll back consumer banking;
- **one environment-variable namespace** — the blast radius of a misconfigured variable would span
  both products;
- **one set of domains and one CDN configuration** — which is exactly how an admin console became
  reachable on a customer domain in this repository before.

Shared infrastructure is permitted only where the architecture requires it, and it is **not** a
licence to merge deployments. `product-separation.test.ts` asserts Collect stays out of those two
files, so this decision cannot be quietly reversed.

**The database is decided: Collect gets its own PostgreSQL, in the Collect project.** Railway's
private network is scoped to a single project, so "separate Railway project" and "shared database over
private networking" are mutually exclusive; sharing would have required exposing the consumer's
database over a public TCP proxy. Approved 2026-08-18 — the consumer PostgreSQL is not shared, not
proxied and not reconfigured, and Collect's database is reachable over private networking only. The
reasoning is in `DATABASE-ARCHITECTURE-DECISION.md`; the runbook is `RAILWAY-SETUP.md`.

---

## 2. The four artifacts

| Artifact | Package | Kind | Deploy target | Default dev port |
|---|---|---|---|---|
| Collection API | `@workspace/collect-api` | Node service | its own Railway project/service | 8080 |
| Merchant dashboard | `@workspace/collect-merchant` | static SPA | its own static host / project | 3100 |
| Payer checkout | `@workspace/collect-checkout` | static SPA | its own static host / project | 3200 |
| Platform admin | `@workspace/collect-admin` | static SPA | its own static host, **network-restricted** | 3300 |

`@workspace/collect-ui` is a source-only design-system package. It has no build and no artifact; each
app compiles it into its own bundle.

---

## 3. Domains

Four distinct origins. The admin console must not share a registrable domain with any
customer-facing surface.

```
api.collect.pulsepay.…            collect-api
dashboard.collect.pulsepay.…      collect-merchant   (merchant staff)
pay.pulsepay.…                    collect-checkout   (the general public)
admin.collect.pulsepay.…          collect-admin      (platform staff, IP/VPN restricted)
```

The consumer product keeps its own separate domains. No Collect surface is served from a consumer
domain and no consumer surface from a Collect domain.

**Checkout is the one surface a member of the public loads**, so it carries `noindex` and
`referrer=no-referrer` (a checkout URL contains a payment's capability token). **Admin carries
`noindex, nofollow, noarchive`** and should additionally sit behind network controls — being found by
accident is a security problem there, not an inconvenience.

---

## 4. Build commands

Each app is built by its own filtered command. There is no `APP_TARGET` flag and no shared bundle —
the pattern that produced the admin-on-a-customer-domain incident is deliberately not used here, and
a test asserts its absence.

```bash
pnpm install --frozen-lockfile

# API
pnpm --filter @workspace/collect-api run build
# start: node --enable-source-maps artifacts/collect-api/dist/index.mjs

# Merchant dashboard  → artifacts/collect-merchant/dist
COLLECT_API_BASE_URL=https://api.collect.pulsepay.example \
  pnpm --filter @workspace/collect-merchant run build

# Checkout            → artifacts/collect-checkout/dist
COLLECT_API_BASE_URL=https://api.collect.pulsepay.example \
  pnpm --filter @workspace/collect-checkout run build

# Admin               → artifacts/collect-admin/dist
COLLECT_API_BASE_URL=https://api.collect.pulsepay.example \
  pnpm --filter @workspace/collect-admin run build
```

`COLLECT_API_BASE_URL` is **required**: every frontend build fails without it, by design, so a bundle
cannot ship pointing at the wrong API. Each SPA needs a rewrite of unknown paths to `/index.html`
(client-side routing) with `/assets/*` immutably cached and `index.html` never cached.

---

## 5. API environment

Full detail — including the `DB-ROLES` provisioning runbook — is in `EXTERNAL-DEPENDENCIES.md`. The
essentials:

| Variable | Notes |
|---|---|
| `COLLECT_APP_ENV` | `development` / `sandbox` / `production`. Stated, never inferred |
| `COLLECT_DATABASE_URL` | **must be the `collect_app` role, never the owner** — RLS is not enforced against a superuser |
| `COLLECT_API_KEY_PEPPER` | mixed into API-key hashes |
| `COLLECT_ENCRYPTION_KEY` | AES-256; MFA and webhook secrets are inert without it |
| `COLLECT_CORS_ALLOWED_ORIGINS` | the three frontend origins above, explicitly. Fails closed when unset |
| `COLLECT_SESSION_COOKIE_SAMESITE` | `lax` for subdomains of one registrable domain; `none` cross-domain |
| `COLLECT_TRUST_PROXY` | `true` only behind a proxy we control |
| `COLLECT_RATE_LIMIT_*`, `COLLECT_AUTH_RATE_LIMIT_*` | per-credential and per-IP limits |

**This points at Collect's own PostgreSQL, in the Collect Railway project**, over private networking,
with the public TCP proxy disabled. The consumer database is never a valid target for it.

Collect uses its own `collect` schema, its own tables, its own `collect_app` least-privilege role and
its own row-level security, and shares no tables with the consumer product. Those exist to isolate
merchants from each other inside Collect.

Migrations run as the **owner** role (`COLLECT_MIGRATION_DATABASE_URL`) while the service itself
connects as `collect_app`. In production they run **inside** Railway as a pre-deploy command, because
a private-only database does not resolve from an operator's machine — `node dist/db/cli/migrate.js`.
See `RAILWAY-SETUP.md` §5.

---

## 6. Deployment order

1. Migrate the database (owner role).
2. Deploy `collect-api`; confirm `GET /v1/ready`.
3. Build and deploy the three SPAs with `COLLECT_API_BASE_URL` pointing at the API.
4. Confirm `COLLECT_CORS_ALLOWED_ORIGINS` lists all three origins — the API fails closed, so a
   missing origin presents as a login that cannot complete.

Rolling back any Collect artifact must not touch the consumer product, and vice versa. That is the
whole point.

---

## 7. Not yet configured

- **No CI/CD pipeline is defined for these artifacts.** The commands above are correct and verified
  locally; wiring them into a pipeline is outstanding ops work.
- **`collect-admin` has no authentication**, because the API has no platform-staff actor. Until that
  exists the console must be treated as network-restricted infrastructure, not as an authenticated
  application. See `DESIGN-SYSTEM.md` §4.3.
- Egress IP allow-listing (`FLW-EGRESS-IP`), settlement enablement (`FLW-SETTLEMENT-APPROVAL`) and
  the shared rate-limit store (`OPS-RATE-LIMIT-STORE`) remain open, per `EXTERNAL-DEPENDENCIES.md`.

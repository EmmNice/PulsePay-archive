# Migrating the admin console from Vercel to Cloudflare Pages

**Short answer: yes, and it is low-risk.** The admin console (`admin.pulsepay.com.ng`)
is a pure static single-page app — no SSR, no serverless/edge functions, no `api/`
directory, no Vercel runtime features. It is a Vite build that talks to the Railway API
cross-origin with a bearer token, and that call is origin-independent. Everything Vercel
does for it is static hosting plus two behaviours (an SPA fallback and response headers),
both of which Cloudflare Pages does natively.

This document is the migration runbook. The repository changes it refers to are already
made and are **additive** — `vercel.json` is untouched, so both platforms work at once and
a cutover can be rolled back at the DNS layer.

## What already changed in the repo

`vite.config.ts` now emits two Cloudflare Pages files into the build output, **for the
admin target only** (the same emit-per-target pattern used for `theme-init.js`, so the
customer bundle served by Railway does not carry them):

- **`_redirects`** — `/*  /index.html  200`, the SPA fallback. Cloudflare serves a real
  static file when one exists and only falls through to this for unmatched routes, so it
  cannot shadow `/assets/*` or `/theme-init.js`. This is simpler than the negative-lookahead
  rewrite in `vercel.json` and needs no equivalent.
- **`_headers`** — cache rules and security headers.
  - `/assets/*` → `immutable`, one year (content-hashed, safe).
  - `/index.html` and `/theme-init.js` → `no-store` (stable URLs, content changes every
    deploy; caching them pins a browser to chunk hashes a later deploy has deleted).
  - `/*` → the security header set the API server applies to the customer origin at runtime
    (`buildCsp()` / `securityHeaders()` in `artifacts/api-server/src/security.ts`): a
    `script-src 'self'` CSP, `X-Frame-Options: DENY`, `X-Content-Type-Options`,
    `Referrer-Policy`, `Permissions-Policy`, and HSTS.

### Why the headers were the real risk

The customer origin gets its security headers from a running Express server. The admin
origin has no server, so on Vercel those headers came from the **Vercel project dashboard**
— not from this repository, and therefore invisible to review. That is exactly the
unreviewable, load-bearing dashboard config that `docs/deployments.md` was written to warn
about. **Before cutover, list the headers currently configured in the Vercel dashboard and
confirm the `_headers` file matches or supersedes them.** If Vercel was applying a CSP the
`_headers` file does not, the console could break on Cloudflare in a way that never appeared
on Vercel; if Vercel was applying nothing, the console is now *better* protected.

## Which Cloudflare product

Cloudflare's dashboard "Import a repository" flow now creates a **Worker** (it shows a
*Deploy command: `npx wrangler deploy`*), not a classic Pages project. Both serve a static
SPA. This repo is set up for the **Workers** path, because that is what the import flow uses:

- `wrangler.jsonc` at the repo root deploys the admin build as an **assets-only Worker**
  (no `main` script — Cloudflare serves the files directly), with SPA fallback.
- The emitted `_headers` and `_redirects` are honoured by Workers Static Assets, so the
  cache rules and security headers described below apply on Workers exactly as on Pages.

Validated locally with `wrangler deploy --dry-run`: wrangler reads `wrangler.jsonc` and all
built files from `artifacts/pulsepay-web/dist/public`.

### The dashboard fields (the "Import a repository" screen)

| Field | Value |
|---|---|
| Project name | `pulsepay` (must match `name` in `wrangler.jsonc`) |
| Build command | `pnpm install --frozen-lockfile && APP_TARGET=admin pnpm --filter @workspace/pulsepay-web run build` |
| Deploy command | `npx wrangler deploy` *(leave as-is — now backed by `wrangler.jsonc`)* |
| Builds for non-production branches | fine to leave on (preview builds) |
| Protect with Cloudflare Access | optional; the admin app already enforces session + 2FA |

Environment variables (Production **and** Preview):

| Variable | Value | Why |
|---|---|---|
| `APP_TARGET` | `admin` | **Mandatory.** Building the wrong target here is the documented portal-swap incident. It is also set inline in the build command as belt-and-braces — keep both. |
| `NODE_VERSION` | `22.23.2` | Match `.node-version`. |

> **Do not use `pnpm run build`** (the default the screen may prefill). At the repo root that
> runs `pnpm -r run build` across every package with no `APP_TARGET`, and the web build throws
> without it — the deploy fails. The command above builds only the admin target.

Everything below describes the equivalent **Cloudflare Pages** settings, if you ever create a
Pages project instead of a Worker. The `_headers`/`_redirects`/`APP_TARGET` reasoning is identical.

## Cloudflare Pages project settings (alternative to Workers)

Create a Pages project connected to the `EmmNice/PulsePay` repository (or use direct upload
/ Wrangler). The build runs at the **repository root** — this is a pnpm monorepo.

| Setting | Value |
|---|---|
| Production branch | `main` |
| Framework preset | None |
| Build command | `APP_TARGET=admin pnpm --filter @workspace/pulsepay-web run build` |
| Build output directory | `artifacts/pulsepay-web/dist/public` |
| Root directory | *(repository root — leave blank)* |
| Install command | `pnpm install --frozen-lockfile` |

Environment variables (Production **and** Preview):

| Variable | Value | Why |
|---|---|---|
| `APP_TARGET` | `admin` | **Mandatory.** The build refuses to run without it, and building the wrong target here is the exact incident `docs/deployments.md` documents — the admin domain served the customer app. It is set inline in the build command above **and** here as a belt-and-braces. |
| `PNPM_VERSION` | `10.34.5` | Match `packageManager` in root `package.json`, so Pages uses the same pnpm the lockfile was written with. |
| `NODE_VERSION` | `22.23.2` | Match `.node-version`. |

> The build command carries `APP_TARGET=admin` inline precisely so it does not depend on the
> dashboard variable — the same reasoning `vercel.json` and `railway.toml` use. Keep both.

## Cutover

1. **Deploy to Pages and test on the `*.pages.dev` URL first**, before touching DNS. Log in,
   complete the second factor, and confirm the console reaches the API (`/api/admin/...`).
   The API's CORS and cookie config already allow `admin.pulsepay.com.ng`; a `*.pages.dev`
   origin will be blocked by CORS, so for the pre-DNS test either add the Pages URL to the
   API's allowed origins temporarily or add the custom domain in Pages first (below).
2. **Add the custom domain** `admin.pulsepay.com.ng` in the Pages project. Cloudflare issues
   the certificate.
3. **Point DNS.** If DNS is already on Cloudflare, the custom-domain step wires it
   automatically. If not, add the `CNAME` Cloudflare shows for the Pages project.
4. **Verify the served build is the admin build**, using the check in `docs/deployments.md`:
   ```bash
   APP_TARGET=admin pnpm --filter @workspace/pulsepay-web run build
   # note artifacts/pulsepay-web/dist/public/assets/index-*.js
   curl -s https://admin.pulsepay.com.ng/ | grep -oE 'index-[A-Za-z0-9_-]+\.js'
   ```
   The hashes must match. Then confirm the headers arrived:
   ```bash
   curl -sI https://admin.pulsepay.com.ng/ | grep -i 'content-security-policy\|x-frame-options\|strict-transport'
   ```
5. **Confirm the second factor and admin cookies still work** end to end. The admin session
   uses `pulse_admin_session` (scoped to `Path=/api/admin`) plus a signed `X-Admin-Token`
   bearer — none of that is origin-bound to Vercel, but exercise it before declaring done.

### Rollback

Until DNS is switched, Vercel still serves the domain — nothing to roll back. After the
switch, rollback is repointing DNS/custom-domain back to Vercel; `vercel.json` is unchanged,
so the Vercel project still builds and serves correctly.

### After cutover is proven

Only once Cloudflare has served the admin domain correctly for long enough to trust:

- Remove the Vercel project (or leave it disconnected as a warm standby).
- Delete `vercel.json` **in the same commit** that updates the `docs/deployments.md` table to
  say Cloudflare, so the repo never disagrees with reality.

## What is NOT affected

- **The customer app and the API on Railway.** Untouched. `railway.toml` and the customer
  build are unchanged, and the emitted Cloudflare files never enter the customer artifact.
- **`vercel.json`.** Left in place deliberately for the coexistence/rollback window.
- **CI.** The `APP_TARGET=admin` production build already runs in `ci.yml` and is unchanged.

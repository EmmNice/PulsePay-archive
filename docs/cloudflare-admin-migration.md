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

## Which Cloudflare product: use Pages

**Recommendation: Cloudflare Pages, not Workers.** The admin console is a pure static SPA
with no server-side code of its own, and Pages is the tool built for exactly that: a build
command and an output directory, native SPA fallback, and first-class `_headers`/`_redirects`
(they originated on Pages). Workers Static Assets can serve the same files, but its advantage
— running server code alongside the assets — is something the admin panel does not need, and
it costs a `wrangler` config and a deploy command to get right.

Both paths are supported in this repo, so the choice is reversible:

- **Pages** reads the emitted `_headers` and `_redirects` from the build output directly. This
  is the recommended path and the fields are below.
- **Workers** uses `wrangler.jsonc` at the repo root (assets-only Worker). Kept for optionality
  — see the section further down. **Pages ignores `wrangler.jsonc`** (Pages only treats a
  wrangler file as its own config when it contains `pages_build_output_dir`, which this one does
  not), so the file is inert on the Pages path.

### Cloudflare Pages project settings (recommended)

Connect the `EmmNice/PulsePay` repository. The build runs at the **repository root** — this is
a pnpm monorepo — and Pages installs dependencies automatically before the build command.

| Field | Value |
|---|---|
| Project name | `pulsepay` |
| Production branch | `main` |
| Framework preset | **None** — do not pick "Vite"; it would guess the wrong build command and output directory for this monorepo. |
| Build command | `pnpm install --frozen-lockfile && APP_TARGET=admin pnpm --filter @workspace/pulsepay-web run build` |
| Build output directory | `artifacts/pulsepay-web/dist/public` |
| Root directory (advanced) | leave as `/` |

Environment variables (Production **and** Preview):

| Variable | Value | Why |
|---|---|---|
| `APP_TARGET` | `admin` | **Mandatory.** Building the wrong target here is the documented portal-swap incident. Set inline in the build command as well — keep both. |
| `NODE_VERSION` | `22.23.2` | Match `.node-version`. |
| `PNPM_VERSION` | `10.34.5` | Match `packageManager` in the root `package.json`. |

> **Do not use `pnpm run build`** (the value the screen may prefill). At the repo root that runs
> `pnpm -r run build` across every package with no `APP_TARGET`, and the web build throws without
> it — the deploy fails. The command above builds only the admin target.

## Workers path (alternative)

If a Worker is used instead of Pages (the dashboard's "Import a repository" flow defaults to
this and shows a *Deploy command: `npx wrangler deploy`*), the repo already carries the config:

- `wrangler.jsonc` at the repo root deploys the admin build as an **assets-only Worker** (no
  `main` script), with SPA fallback via `not_found_handling`. Validated with
  `wrangler deploy --dry-run` (wrangler 4.131.1): it reads the config and all built files.
- Fields: Project name `pulsepay`; Build command
  `pnpm install --frozen-lockfile && APP_TARGET=admin pnpm --filter @workspace/pulsepay-web run build`;
  Deploy command `npx wrangler deploy`; env var `APP_TARGET=admin` (and `NODE_VERSION=22.23.2`).
- The emitted `_headers`/`_redirects` are honoured by Workers Static Assets too, so the cache
  and security headers apply the same as on Pages.

The `_headers`/`_redirects`/`APP_TARGET` reasoning is identical for both paths, and the
`APP_TARGET=admin` inline-in-the-build-command choice is deliberate — it does not depend on
the dashboard variable, the same reasoning `vercel.json` and `railway.toml` use. Keep both.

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

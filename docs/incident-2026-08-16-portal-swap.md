# Customer and admin landing pages were swapped in production

**Severity:** P0 — the customer domain presented an internal admin login to every visitor.
**Detected:** 16 August 2026, reported by the product owner.
**Scope:** the `/` route only, on both production domains.

## Reproduction

Both domains were loaded in a real browser against production before anything was changed.

| URL | Hosting | `/` rendered | `/login` | `/admin-login` |
|---|---|---|---|---|
| `https://pulsepay.com.ng` (customer) | Railway | **"Admin Command Center"** ✗ | customer "Welcome back" ✓ | admin login |
| `https://admin.pulsepay.com.ng` (admin) | Vercel | **customer marketing landing page** ✗ | customer login | admin login ✓ |

So the two entry points were exactly transposed, and **only at `/`**. Every other route
on both deployments resolved correctly, because only one line is conditional on the
portal flag:

```tsx
<Route path="/" component={IS_ADMIN_PORTAL_BUILD ? AdminLogin : Home} />
```

That is why the fault looked like a whole-application swap while `/login` kept working:
there is one React bundle serving both products, and this flag decides a single route.

## What it was not

Ruled out by inspection, so the same ground is not covered again:

- **DNS and hosting targets are correct.** `pulsepay.com.ng` → Railway (`server: railway-hikari`), `admin.pulsepay.com.ng` → Vercel (`server: Vercel`). Each domain reaches the host it should.
- **Not a rewrite or SPA-fallback fault.** `vercel.json` rewrites everything except `/assets/` to `/index.html`, which is correct for a SPA and identical for both products. Railway serves the bundle through the API server's static handler. Both return the same `index.html`, as they should — the bundles differ, not the shell.
- **Not a redirect.** Both domains answer `200` at `/` with no `Location` header. Nothing is redirecting anywhere.
- **Not a base-path fault.** Asset URLs resolve correctly on both; `BASE_PATH` is `/` on both.
- **Not a post-login redirect.** `/login` renders the correct customer form on the customer domain and authenticates normally.
- **Not a stale cache.** The two deployments serve *different* entry bundle hashes (`index-DgcPlOVI.js` vs `index-CqEQdWrn.js`), proving two distinct builds rather than one artifact cached under two names.

## Root cause

`IS_ADMIN_PORTAL_BUILD` is resolved at **build** time:

```ts
const IS_ADMIN_PORTAL_BUILD = import.meta.env.VITE_ADMIN_PORTAL === "true";
```

`VITE_ADMIN_PORTAL` was set **nowhere in version control**. Neither `vercel.json` nor
`railway.toml` mentioned it. Its value came exclusively from an environment variable
configured by hand in each hosting dashboard.

Both dashboards were wrong in opposite directions: the flag was set to `true` on the
Railway project (which serves customers) and left unset on the Vercel project (which
serves admins). The differing bundle hashes confirm each deployment compiled a different
literal into its bundle.

The deeper cause is that **which product a deployment is was not expressed in
version-controlled configuration.** Two deployments built the identical target from
identical committed config, and their entire customer-versus-admin identity rested on a
dashboard toggle that no build step, test, or review could see. A single mis-set variable
silently republished the internal admin console on the public customer domain, and nothing
failed.

This is also a regression in kind, not in code. PR #167 correctly removed the previous
hostname sniffing (`hostname.endsWith(".vercel.app") || ...`) because a hostname is not a
configuration decision — but it replaced it with an opt-in flag whose *absence* is
indistinguishable from a deliberate "this is the customer app", and put that flag
somewhere unreviewable.

## Fix

Configuration now decides this in the repository, and an ambiguous build cannot ship.

1. **The flag is pinned in each deployment's committed build command**, inline, so it
   takes precedence over whatever the dashboard says:
   - `vercel.json` → `VITE_ADMIN_PORTAL=true` (admin portal)
   - `railway.toml` → `VITE_ADMIN_PORTAL=false` (customer app)

   A stray or forgotten dashboard variable can no longer swap the two products.

2. **The build refuses to produce an ambiguous bundle.** `vite.config.ts` fails when
   `VITE_ADMIN_PORTAL` is missing or is anything other than `true`/`false`. Previously an
   unset flag silently meant "customer app", which is exactly how the admin deployment
   came to serve the customer landing page.

3. **A regression test** asserts both deploy configs pin the flag, and pin it to opposite
   values.

## Session and auth boundary

Checked, because a swapped entry point invites the question. **The isolation from PR #167
is intact and was never affected by this fault.**

- The customer session is `pulse_user_session`; the admin capability is a separate signed
  cookie `pulse_admin_session` scoped to `Path=/api/admin`, so browsers do not attach it to
  any consumer route.
- Admin access requires **both** cookies naming the same person, plus a verified second
  factor. A customer session alone grants nothing.
- The admin deployment is cross-origin to the API, so it authenticates with a signed
  `X-Admin-Token` bearer held in `sessionStorage` and attached only to `/api/admin/` paths.
- The bug changed **which component renders at `/`** and nothing else. No cookie name,
  scope, origin allowlist, session issuance, or post-login redirect was involved. Rendering
  the admin login form on the customer domain did not grant any admin capability: the form
  posts to the admin login endpoint, which still requires an admin role and the second
  factor.

So the exposure was that the customer domain **advertised the existence of the admin
console** and presented its login form to the public — bad, and a reconnaissance aid — but
it did not weaken the authentication boundary.

## Follow-up

- The dashboard variables should still be corrected to match the committed values, so the
  two sources agree. The build no longer depends on them, but leaving them contradictory is
  a trap for the next person.
- Consider giving the admin console its own Vite entry and its own bundle. One bundle
  serving both products means the admin console's code is downloadable from the customer
  origin, and it makes a one-line flag load-bearing for the separation.

# Production deployments

Two deployments are built from this one repository, and they serve **different
products**. Which product a deployment is depends on a single build flag, so this
file is the reference for what that flag must be and why it is not left to a
dashboard.

| Domain | Host | Product | `APP_TARGET` | Config |
|---|---|---|---|---|
| `pulsepay.com.ng` | Railway | Customer app **and** the API | `customer` | `railway.toml` |
| `staff.pulsepay.com.ng` | Cloudflare Pages | Admin console (static) | `admin` | `wrangler.jsonc` / Pages settings |

> The admin console is moving to **`staff.pulsepay.com.ng` on Cloudflare Pages**
> (`docs/cloudflare-admin-migration.md`). The build emits `_headers`/`_redirects` for the
> admin target, and the API trusts **both** `staff.` and `admin.` origins during the
> transition (`_hardcodedOrigins` in `app.ts`; WebAuthn defaults in `adminWebauthn.ts` now
> point at `staff.`). `vercel.json` is kept until `staff.` is confirmed live, then it and the
> old `admin.pulsepay.com.ng` Vercel project can be retired.
>
> The `APP_TARGET` value is still `admin` — that selects which *app* to build (the admin
> console), and is unrelated to the `staff.` hostname.

## Two applications, two bundles

`APP_TARGET` selects an **entry point**, not a runtime branch:

| `APP_TARGET` | `@app-root` resolves to | `@admin-headers` resolves to |
|---|---|---|
| `customer` | `src/CustomerApp.tsx` | `src/lib/adminHeaders.customer.ts` (stub) |
| `admin` | `src/AdminApp.tsx` | `src/lib/adminHeaders.admin.ts` |

`src/main.tsx` imports `@app-root` and nothing else, so the application that was not
selected has no path into the import graph and Rollup cannot emit it. This does not
depend on tree-shaking succeeding — the module is never reachable.

**What this replaced.** Both products used to be one bundle with a flag deciding what
`/` rendered:

```tsx
<Route path="/" component={IS_ADMIN_PORTAL_BUILD ? AdminLogin : Home} />
```

Three problems, all now gone:

1. **Every customer downloaded the admin console.** `Admin.tsx` is around five
   thousand lines. Lazy-loading kept it out of the first chunk, not out of the
   deployment — the chunk sat on the customer origin, fetchable by anyone who guessed
   its name, along with a ~380 kB charting library only admin screens used.
2. **`/admin` had to be special-cased** on the customer origin, and the special case
   leaked. It answered a 61-byte bare 404 while every other unknown path answered the
   4 kB app shell, so the difference told a scanner those paths were handled specially.
3. **One flag was load-bearing for the separation**, and it lived only in a hosting
   dashboard where nobody could review it. Set on the wrong deployment, it published
   the internal console on the public customer domain — which is what happened.

`/admin` and `/admin-login` on `pulsepay.com.ng` now fall through to the ordinary
customer `NotFound`, byte-identical to `/xyzzy`, because there is genuinely nothing
there to hide.

The target is assigned inline in each committed build command, so it takes precedence
over any dashboard variable, and `vite.config.ts` refuses to build without it.

**Do not move this value back into a dashboard.** Any leftover `VITE_ADMIN_PORTAL`
variable is now inert and should be deleted so it cannot mislead.

## vercel.json has no comments — deliberately

JSON has no comment syntax, and Vercel **validates `vercel.json` against a schema and
rejects unknown top-level properties**. A `"//"` key added as an explanatory comment
fails the deployment with an invalid-configuration error.

That is not hypothetical: it happened while fixing the incident above. The Railway
deploy succeeded and the Vercel deploy failed, so the customer domain was corrected
while the admin domain kept serving the previous (wrong) bundle — a half-applied fix,
which is worse than none, because the surface looks partly correct.

So explanation for the Vercel configuration lives here, in this file. `railway.toml`
is TOML and does support comments, which is why the reasoning is inline there.

## Verifying a deployment served the right build

The builds are reproducible, so a deployed artifact can be identified exactly. Build a
target locally and compare the entry bundle hash with what production serves:

```bash
APP_TARGET=customer BASE_PATH=/ pnpm --filter @workspace/pulsepay-web run build
# note artifacts/pulsepay-web/dist/public/assets/index-*.js

curl -s https://pulsepay.com.ng/ | grep -oE 'index-[A-Za-z0-9_-]+\.js'
curl -s https://staff.pulsepay.com.ng/ | grep -oE 'index-[A-Za-z0-9_-]+\.js'
```

The customer domain must serve the hash produced with `APP_TARGET=customer`, and the
admin domain (`staff.pulsepay.com.ng`) the hash from `APP_TARGET=admin`. This is how the
original portal swap was proven rather than guessed.

A stronger check, which does not need production at all: confirm each artifact contains
only its own application.

```bash
pnpm --filter @workspace/pulsepay-web test src/__tests__/bundle-separation.test.ts
```

That builds both targets and asserts the customer output contains no admin markers
(`Admin Command Center`, `X-Admin-Token`, `/api/admin/session`, no `Admin*` chunk, no
charting chunk) and the admin output contains no customer markers. It is the only
check that can establish this, because a shared module or a default argument is enough
to pull one application's strings into the other while every source file still looks
correct — which happened twice while the split was being made.

Check the deploy actually succeeded before trusting what a domain serves, because a
failed build leaves the previous deployment live:

```bash
gh api "repos/EmmNice/PulsePay/deployments?per_page=4" --jq '.[] | {id, environment, sha: .sha[0:8]}'
gh api "repos/EmmNice/PulsePay/deployments/<id>/statuses" --jq '.[] | {state, description}'
```

## Session boundaries

The two products do not share authentication:

- Customer session cookie: `pulse_user_session`.
- Admin capability: `pulse_admin_session`, a separate signed cookie scoped to
  `Path=/api/admin`, so browsers never attach it to a consumer route. Admin access
  requires both cookies naming the same person plus a verified second factor.
- The admin deployment is cross-origin to the API, so it also sends a signed
  `X-Admin-Token` bearer from `sessionStorage`, attached only to `/api/admin/` paths.

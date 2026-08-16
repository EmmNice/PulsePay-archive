# Production deployments

Two deployments are built from this one repository, and they serve **different
products**. Which product a deployment is depends on a single build flag, so this
file is the reference for what that flag must be and why it is not left to a
dashboard.

| Domain | Host | Product | `VITE_ADMIN_PORTAL` | Config |
|---|---|---|---|---|
| `pulsepay.com.ng` | Railway | Customer app **and** the API | `false` | `railway.toml` |
| `admin.pulsepay.com.ng` | Vercel | Admin console (static) | `true` | `vercel.json` |

## Why the flag is pinned in committed config

`artifacts/pulsepay-web/src/App.tsx` resolves it at build time:

```ts
const IS_ADMIN_PORTAL_BUILD = import.meta.env.VITE_ADMIN_PORTAL === "true";
```

and it decides one route:

```tsx
<Route path="/" component={IS_ADMIN_PORTAL_BUILD ? AdminLogin : Home} />
```

This variable used to exist only as a hand-entered value in each hosting dashboard.
It was set on the wrong project, and the public customer domain served the internal
admin login to every visitor while the admin domain served the marketing page. See
`docs/incident-2026-08-16-portal-swap.md`.

It is now assigned inline in each deployment's build command, which takes precedence
over any dashboard variable, and `vite.config.ts` fails the build outright if the
value is missing or is not exactly `true`/`false`. An unset flag used to mean
"customer app" silently, which is how the admin deployment came to build the wrong
product.

**Do not move this value back into a dashboard.** The dashboards should be kept
consistent with the table above so the two sources do not contradict each other, but
the build no longer depends on them.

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

The flag is compiled in, so the deployed artifact can be identified. Build each value
locally and compare the entry bundle hash with what production serves:

```bash
VITE_ADMIN_PORTAL=false BASE_PATH=/ pnpm --filter @workspace/pulsepay-web run build
# note artifacts/pulsepay-web/dist/public/assets/index-*.js

curl -s https://pulsepay.com.ng/ | grep -oE 'index-[A-Za-z0-9_-]+\.js'
curl -s https://admin.pulsepay.com.ng/ | grep -oE 'index-[A-Za-z0-9_-]+\.js'
```

The customer domain must serve the hash produced with `false`, and the admin domain
the hash produced with `true`. The builds are reproducible, so the hashes match
exactly — this is how the original swap was proven rather than guessed.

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

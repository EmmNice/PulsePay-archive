---
inclusion: always
---

# PulsePay Consumer and PulsePay Payment Collection are separate products

**Owner instruction, not a preference.** PulsePay Consumer Banking and PulsePay Payment Collection
are two separate operational products that belong to the same company. Payment Collection is **not**
a feature, module, tab or section of the consumer application.

## Hard rules

1. **Never embed Payment Collection into the consumer application.** `artifacts/api-server`,
   `artifacts/pulsepay-web` and `artifacts/pulsepay-mobile` must contain **no** Payment Collection
   screens, navigation, staff tools, merchant-management functionality, settlement or reconciliation
   tooling, or admin functionality. Not even a link.

2. **Never import across the boundary, in either direction.** No consumer package may depend on a
   `@workspace/collect-*` package, and no Collect package may depend on a consumer package. Collect
   deliberately carries its own money module and its own webhook pipeline rather than reaching across;
   that duplication is a tracked convergence, not a problem to solve by coupling.

3. **The consumer application must never read or write the `collect` schema.** Collect owns its own
   tables, its own database roles and its own row-level security.

4. **The three Collect applications stay independently deployable** — `collect-merchant`,
   `collect-checkout`, `collect-admin` — each with its own package, bundle, routes, permissions,
   staff roles, navigation, dev port, domain and deployment lifecycle. **Never** introduce an
   `APP_TARGET`-style flag that builds several apps from one package: that pattern already put an
   admin console on a customer domain in this repository.

5. **Never add a Collect service to `railway.toml` or `vercel.json`.** Those deploy the consumer
   product. Collect deploys from a **separate Railway project** with separate lifecycles, environment
   variables and rollbacks. Each Collect service carries its own configuration at
   `artifacts/<service>/railway.json` with its own Dockerfile, health check and `watchPatterns`
   scoped to its own directory — so a consumer-only commit never redeploys Collect. No Collect
   `railway.*` file belongs at the repository root. Runbook:
   `docs/payment-collection/RAILWAY-SETUP.md`.

## What sharing IS permitted

Only where the architecture explicitly requires it:

- **The pnpm workspace and its dependency catalogue** — build tooling, which says nothing about
  product boundaries.
- **No database instance is shared.** Decided 2026-08-18: Collect has its **own PostgreSQL in its own
  Railway project**, with its own `collect` schema, `collect_app` least-privilege role and RLS. The
  consumer PostgreSQL must not be shared with Collect, proxied for Collect, or reconfigured for
  Collect — and Collect must never be pointed at it. Railway's private network is scoped to a single
  project, so cross-project database connectivity does not exist and must not be assumed; the only way
  to create it is a public TCP proxy on the consumer's banking database, which is prohibited. See
  `docs/payment-collection/DATABASE-ARCHITECTURE-DECISION.md`.
- **`@workspace/collect-ui`**, shared *only among the three Collect apps*, as source. It is never
  consumed by the consumer product.

Shared infrastructure is **not** permission to merge the products. Do not merge them for convenience,
for code reuse, for a simpler deployment, or because a file already exists.

## This is enforced by a test

`artifacts/collect-api/src/__tests__/product-separation.test.ts` fails the build if any rule above is
broken — including a check that the guard itself is not vacuous. If that test fails, the boundary has
been crossed; fix the crossing rather than the test.

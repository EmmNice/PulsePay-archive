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
   product. Collect's deployment configuration is `docs/payment-collection/DEPLOYMENT.md` and belongs
   to separate projects with separate lifecycles, environment variables and rollbacks.

## What sharing IS permitted

Only where the architecture explicitly requires it:

- **The pnpm workspace and its dependency catalogue** — build tooling, which says nothing about
  product boundaries.
- **The database instance is an open decision, not a permission.** Collect always has its own
  `collect` schema, `collect_app` least-privilege role and RLS. Whether that lives on its own
  PostgreSQL or on a shared one is pending owner approval — see
  `docs/payment-collection/DATABASE-ARCHITECTURE-DECISION.md`. Do not assume cross-project database
  connectivity: Railway's private network is scoped to a single project.
- **`@workspace/collect-ui`**, shared *only among the three Collect apps*, as source. It is never
  consumed by the consumer product.

Shared infrastructure is **not** permission to merge the products. Do not merge them for convenience,
for code reuse, for a simpler deployment, or because a file already exists.

## This is enforced by a test

`artifacts/collect-api/src/__tests__/product-separation.test.ts` fails the build if any rule above is
broken — including a check that the guard itself is not vacuous. If that test fails, the boundary has
been crossed; fix the crossing rather than the test.

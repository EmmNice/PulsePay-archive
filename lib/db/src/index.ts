/**
 * The database schema. Tables and types only — no connection.
 *
 * This module used to open its own `pg.Pool` at import time:
 *
 *     export const pool = new Pool({ connectionString: process.env.DATABASE_URL });
 *     export const db = drizzle(pool, { schema });
 *
 * Nothing ever imported either of them. Every consumer imports table objects
 * (`users`, `wallets`, `transactions`, …) and gets its `db` from
 * `api-server/src/db.ts`, which is also what the session store reuses. So the pool
 * here was created on every boot and never used, which caused three problems:
 *
 *   1. **A second pool against the same database.** Two pools is precisely the
 *      failure this codebase has already hit once — see the comment in
 *      `integrations/auth/oidcAuth.ts`, where connection exhaustion made session
 *      saves hang silently and crashed the container. It mattered less while it sat
 *      idle, but it was one stray import away from being real, and it matters more
 *      on RDS than it did on Neon: RDS enforces a hard `max_connections` for the
 *      instance class, where Neon's pooler absorbed overflow.
 *
 *   2. **It forced `DATABASE_URL` to exist.** The api-server resolves
 *      `PRIMARY_DATABASE_URL || DATABASE_URL`, but this module read `DATABASE_URL`
 *      alone and threw at import if it was missing. So an operator who set only
 *      `PRIMARY_DATABASE_URL` could not boot, and the reason would surface as a
 *      schema package complaining about a database.
 *
 *   3. **The two could point at different databases.** With both variables set to
 *      different values — say one left over from the previous provider — the app
 *      would read tables through one connection and this pool through another. That
 *      is silent and near-impossible to diagnose.
 *
 * A schema package should not own a connection. Connection configuration lives in
 * one place, `api-server/src/db.ts`.
 */
export * from "./schema";

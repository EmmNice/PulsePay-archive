/**
 * Tenant-scoped database access.
 *
 * THE ONLY WAY TO REACH MERCHANT DATA. Every read and write goes through
 * `withTenant`, which opens a transaction, drops to the restricted `collect_app`
 * role, and declares which merchant and which environment the work belongs to.
 * Row-level security does the rest, so a repository that forgets a `WHERE`
 * clause returns nothing instead of somebody else's money.
 *
 * WHY A TRANSACTION IS MANDATORY, NOT AN OPTIMISATION
 *
 *   Scope is carried by `SET LOCAL` / `set_config(..., true)`, which is
 *   transaction-scoped. Outside a transaction the setting would persist on the
 *   pooled connection and leak into whatever request picked it up next — the
 *   worst possible failure, since it would silently hand one merchant another's
 *   scope. Wrapping every unit of work in a transaction is what makes the leak
 *   impossible rather than unlikely.
 *
 * WHY set_config INSTEAD OF `SET LOCAL app.business_id = $1`
 *
 *   `SET` does not accept bind parameters. Writing it would mean interpolating a
 *   value into SQL on the security-critical path, which is precisely where that
 *   habit must not exist. `set_config('app.business_id', $1, true)` is an
 *   ordinary function call and takes parameters properly.
 *
 * WHY THE ROLE NAME IS INTERPOLATED, AND WHY THAT IS SAFE
 *
 *   `SET LOCAL ROLE` also cannot be parameterised, and unlike the scope values
 *   there is no function form. The role therefore comes from a closed union of
 *   two constants that never touch user input, and is validated against an
 *   allow-list immediately before use so a future refactor cannot widen it.
 */
import { type SQL, sql } from "drizzle-orm";
import type { ExtractTablesWithRelations } from "drizzle-orm";
import type { PgQueryResultHKT, PgTransaction } from "drizzle-orm/pg-core";
import type { DataEnvironment } from "../config/env.js";
import * as schema from "./schema/index.js";

/**
 * A transaction handle carrying the full schema for type-safe queries.
 *
 * Written against the generic `PgQueryResultHKT` so the same handle type serves
 * both the production `node-postgres` driver and the in-process Postgres the
 * tests run against — no branching, and no separate typing for tests.
 */
export type CollectTx = PgTransaction<
  PgQueryResultHKT,
  typeof schema,
  ExtractTablesWithRelations<typeof schema>
>;

/** The minimum a Drizzle database must offer. Both drivers satisfy it. */
export interface TransactionalDatabase {
  transaction<T>(work: (tx: CollectTx) => Promise<T>): Promise<T>;
}

/** The two roles migration 0002 creates. Nothing else may ever appear here. */
const ROLES = ["collect_app", "collect_service"] as const;
type CollectRole = (typeof ROLES)[number];

export class TenantScopeError extends Error {
  override readonly name = "TenantScopeError";
}

/**
 * Proof that the current unit of work is scoped to one merchant.
 *
 * Repositories take this rather than a bare transaction, so a query against
 * merchant data cannot be written without a merchant and an environment in hand.
 * It is constructible only by `withTenant`.
 */
export interface TenantScope {
  readonly businessId: number;
  readonly environment: DataEnvironment;
  readonly tx: CollectTx;
}

/**
 * Cross-tenant work: inbound webhook ingestion, reconciliation, settlement sync
 * and platform administration.
 *
 * A separate type from `TenantScope` on purpose. These are genuinely different
 * capabilities — an inbound webhook has no merchant until it has been attributed
 * — and a function that accepts either would be a function whose isolation
 * guarantees depend on its caller. A repository signature says which it needs.
 */
export interface ServiceScope {
  readonly tx: CollectTx;
}

export interface CollectDatabase {
  withTenant<T>(
    scope: { readonly businessId: number; readonly environment: DataEnvironment },
    work: (scope: TenantScope) => Promise<T>,
  ): Promise<T>;
  withService<T>(work: (scope: ServiceScope) => Promise<T>): Promise<T>;
}

function assertRole(role: string): CollectRole {
  if (!(ROLES as readonly string[]).includes(role)) {
    throw new TenantScopeError(
      `"${role}" is not a recognised database role. Expected one of: ${ROLES.join(", ")}.`,
    );
  }
  return role as CollectRole;
}

function setRole(role: CollectRole): SQL {
  // sql.raw is used because SET LOCAL ROLE takes no parameters. The value has
  // just been checked against the closed allow-list above and never derives from
  // a request.
  return sql.raw(`SET LOCAL ROLE ${assertRole(role)}`);
}

/**
 * Build the scoped accessors over a Drizzle database.
 *
 * The database handed in must already authenticate as a role that row-level
 * security applies to. Connecting as the schema owner or a superuser makes every
 * policy inert while leaving it visible in the schema — the failure mode that
 * looks correct in review and is absent in production.
 */
export function createCollectDatabase(db: TransactionalDatabase): CollectDatabase {
  return {
    async withTenant(scope, work) {
      if (!Number.isInteger(scope.businessId) || scope.businessId <= 0) {
        // A NaN or zero id would be coerced to an empty setting, and the policy
        // would then see NULL and return no rows. That is safe but silent, and a
        // caller passing a bad id deserves to hear about it.
        throw new TenantScopeError(
          `businessId must be a positive integer, received ${String(scope.businessId)}.`,
        );
      }
      if (scope.environment !== "sandbox" && scope.environment !== "production") {
        throw new TenantScopeError(
          `environment must be "sandbox" or "production", received ${String(scope.environment)}.`,
        );
      }

      return db.transaction(async (tx) => {
        await tx.execute(setRole("collect_app"));
        // The third argument, true, makes these local to the transaction so they
        // cannot outlive it on a pooled connection.
        await tx.execute(
          sql`SELECT set_config('app.business_id', ${String(scope.businessId)}, true)`,
        );
        await tx.execute(sql`SELECT set_config('app.environment', ${scope.environment}, true)`);
        return work({ businessId: scope.businessId, environment: scope.environment, tx });
      });
    },

    async withService(work) {
      return db.transaction(async (tx) => {
        await tx.execute(setRole("collect_service"));
        // Deliberately no scope is set. The service role's policy does not consult
        // it, and setting one here would imply a constraint that is not being
        // applied.
        return work({ tx });
      });
    },
  };
}

/**
 * Guard for a raw filter written by hand.
 *
 * Row-level security is the real enforcement, but a repository should still say
 * what it means. Where a query is assembled dynamically, this keeps the scope
 * from being dropped by accident and makes the intent reviewable.
 */
export function assertScoped(scope: TenantScope, businessId: number): void {
  if (scope.businessId !== businessId) {
    throw new TenantScopeError(
      `Refusing to query business ${businessId} from a scope bound to ${scope.businessId}.`,
    );
  }
}

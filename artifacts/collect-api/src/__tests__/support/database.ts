/**
 * Test database harness.
 *
 * Uses PGlite — real Postgres compiled to WebAssembly, running in-process — so
 * the migration and row-level-security tests exercise the actual SQL rather than
 * a mock. That matters more than usual here: RLS, constraint triggers, partial
 * indexes and `FORCE ROW LEVEL SECURITY` have no meaningful stand-in, and a
 * fake would let us "prove" isolation that the real database does not enforce.
 *
 * IMPORTANT: PGlite connects as `postgres`, a SUPERUSER, and a superuser
 * bypasses row-level security even when FORCE is set. Every tenant-scoped
 * assertion must therefore go through `asTenant`/`asService`, which switch role
 * with SET LOCAL. Querying the harness directly is the platform view, not a
 * tenant view — that asymmetry is the whole point, and it mirrors production,
 * where the application connects as `collect_app` and never as the owner.
 */
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { pgliteDriver } from "../../db/migrations/driver.js";
import { migrate } from "../../db/migrations/runner.js";
import { type CollectDatabase, createCollectDatabase } from "../../db/client.js";
import * as schema from "../../db/schema/index.js";

export interface TestDatabase {
  readonly db: PGlite;
  /**
   * The real application client, over the same in-process Postgres.
   *
   * Isolation must be provable through the code that actually runs in
   * production, not only through hand-written SQL that happens to set the same
   * session variables.
   */
  readonly collect: CollectDatabase;
  /** Run statements as the platform/owner connection (RLS bypassed). */
  exec(sql: string): Promise<void>;
  query<T = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<T[]>;
  /**
   * Run a callback as `collect_app` scoped to one business, inside a transaction.
   *
   * The environment defaults to `sandbox` because that is what most fixtures use.
   * It is set on every call, and must be: since migration 0004 the tenant policy
   * constrains the environment too, so a scope that declares only a business sees
   * nothing on any table carrying an `environment` column. Pass `null` for
   * `businessId` to simulate a code path that established no scope at all.
   */
  asTenant<T>(
    businessId: number | bigint | null,
    work: (tx: TenantSession) => Promise<T>,
    environment?: "sandbox" | "production",
  ): Promise<T>;
  /** Run as `collect_app` with a business but deliberately no environment declared. */
  asTenantWithoutEnvironment<T>(
    businessId: number | bigint,
    work: (tx: TenantSession) => Promise<T>,
  ): Promise<T>;
  /** Run a callback as `collect_service`, which legitimately spans tenants. */
  asService<T>(work: (tx: TenantSession) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export interface TenantSession {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<T[]>;
  /** Row count affected, for asserting that a cross-tenant write touched nothing. */
  affected(sql: string, params?: readonly unknown[]): Promise<number>;
}

export async function createTestDatabase(): Promise<TestDatabase> {
  const db = new PGlite();
  await migrate(pgliteDriver(db), { appliedBy: "test" });

  const runScoped = async <T>(
    role: "collect_app" | "collect_service",
    businessId: number | bigint | null,
    work: (tx: TenantSession) => Promise<T>,
    environment: "sandbox" | "production" | null = "sandbox",
  ): Promise<T> => {
    await db.exec("BEGIN");
    try {
      await db.exec(`SET LOCAL ROLE ${role}`);
      if (businessId !== null) {
        await db.exec(`SET LOCAL app.business_id = '${businessId}'`);
      }
      if (environment !== null) {
        await db.exec(`SET LOCAL app.environment = '${environment}'`);
      }
      const session: TenantSession = {
        async query<R>(sql: string, params?: readonly unknown[]) {
          const result = await db.query(sql, params as unknown[] | undefined);
          return result.rows as R[];
        },
        async affected(sql: string, params?: readonly unknown[]) {
          const result = await db.query(sql, params as unknown[] | undefined);
          return result.affectedRows ?? 0;
        },
      };
      const value = await work(session);
      await db.exec("COMMIT");
      return value;
    } catch (error) {
      await db.exec("ROLLBACK");
      throw error;
    }
  };

  return {
    db,
    collect: createCollectDatabase(drizzle(db, { schema })),
    async exec(sql: string) {
      await db.exec(sql);
    },
    async query<T>(sql: string, params?: readonly unknown[]) {
      const result = await db.query(sql, params as unknown[] | undefined);
      return result.rows as T[];
    },
    asTenant: (businessId, work, environment = "sandbox") =>
      runScoped("collect_app", businessId, work, environment),
    asTenantWithoutEnvironment: (businessId, work) =>
      runScoped("collect_app", businessId, work, null),
    asService: (work) => runScoped("collect_service", null, work),
    async close() {
      await db.close();
    },
  };
}

/**
 * Capture a rejection so its Postgres error code and message can be asserted.
 *
 * WALKS THE CAUSE CHAIN, and has to. Drizzle wraps a driver error in its own
 * `Failed query: update "collect"."transactions" ...` message and hangs the real
 * one off `cause` — so a test asserting on the message alone would see only the
 * SQL it already knew it sent. The database's explanation of *why* it refused,
 * which is the thing worth asserting, is one or more levels down.
 *
 * The chain is flattened into `message` rather than returning only the innermost,
 * because Drizzle's own wrapper is occasionally the useful part and discarding it
 * would trade one blind spot for another.
 */
export async function captureError(
  work: () => Promise<unknown>,
): Promise<{ code?: string; message: string }> {
  try {
    await work();
  } catch (error: unknown) {
    const messages: string[] = [];
    let code: string | undefined;
    let current: unknown = error;
    // Bounded, so a self-referential cause cannot spin forever.
    for (let depth = 0; current && depth < 8; depth += 1) {
      const link = current as { code?: string; message?: string; cause?: unknown };
      if (code === undefined && typeof link.code === "string") code = link.code;
      if (typeof link.message === "string") messages.push(link.message);
      current = link.cause;
    }
    return {
      code,
      message: messages.length > 0 ? messages.join(" | ") : String(error),
    };
  }
  throw new Error("Expected the operation to fail, but it succeeded.");
}

let sequence = 0;

/**
 * Insert a business plus its mandatory owner, as the platform would.
 *
 * Returns the internal id, because tenant scope is keyed on it.
 */
export async function seedBusiness(
  database: TestDatabase,
  overrides: { legalName?: string; onboardingState?: string; liveEnabled?: boolean } = {},
): Promise<number> {
  sequence += 1;
  const suffix = sequence;
  const rows = await database.query<{ id: number }>(
    `INSERT INTO collect.businesses
       (public_id, legal_name, business_type, support_email, onboarding_state, live_enabled)
     VALUES ($1, $2, 'limited_company', $3, $4, $5)
     RETURNING id`,
    [
      `bus_test${suffix}`,
      overrides.legalName ?? `Test Business ${suffix}`,
      `support${suffix}@example.test`,
      overrides.onboardingState ?? "draft",
      overrides.liveEnabled ?? false,
    ],
  );
  const businessId = rows[0]!.id;

  await database.query(
    `INSERT INTO collect.business_users
       (public_id, business_id, email, role, status)
     VALUES ($1, $2, $3, 'owner', 'active')`,
    [`usr_test${suffix}`, businessId, `owner${suffix}@example.test`],
  );

  return businessId;
}

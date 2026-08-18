/**
 * Production database connection.
 *
 * Separate from `client.ts` so the scoping logic can be tested against
 * in-process Postgres without dragging a connection pool into the test process.
 */
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { databaseUrl } from "../config/env.js";
import { type CollectDatabase, createCollectDatabase } from "./client.js";
import * as schema from "./schema/index.js";

export interface ConnectionHandle {
  readonly database: CollectDatabase;
  /** Verify the connection is usable and NOT over-privileged. */
  verify(): Promise<void>;
  close(): Promise<void>;
}

export function connect(connectionString: string = databaseUrl()): ConnectionHandle {
  const pool = new Pool({
    connectionString,
    // Every unit of work is a short transaction, so a modest pool is right; the
    // cost of an idle connection is a server-side slot we do not need.
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });

  const db = drizzle(pool, { schema });

  return {
    database: createCollectDatabase(db),

    /**
     * Refuse to run if the connection is a superuser.
     *
     * This is the single most consequential misconfiguration available: row-level
     * security does not apply to a superuser even with FORCE ROW LEVEL SECURITY
     * set, so every isolation policy would remain visible in the schema and do
     * nothing at all. Managed Postgres hands out a superuser by default, which
     * makes it the likely accident rather than an exotic one — so it is checked
     * at startup rather than trusted.
     */
    async verify() {
      const result = await pool.query<{ rolsuper: boolean; current_user: string }>(
        `SELECT rolsuper, current_user FROM pg_roles WHERE rolname = current_user`,
      );
      const row = result.rows[0];
      if (!row) {
        throw new Error("Could not determine the current database role.");
      }
      if (row.rolsuper) {
        throw new Error(
          `COLLECT_DATABASE_URL authenticates as "${row.current_user}", which is a SUPERUSER. ` +
            `Row-level security does not apply to a superuser even with FORCE ROW LEVEL ` +
            `SECURITY, so tenant isolation would be silently disabled. Use the collect_app ` +
            `role. See docs/payment-collection/EXTERNAL-DEPENDENCIES.md → DB-ROLES.`,
        );
      }
    },

    async close() {
      await pool.end();
    },
  };
}

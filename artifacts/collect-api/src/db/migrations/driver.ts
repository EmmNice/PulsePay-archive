/**
 * Minimal database interface the migration runner needs.
 *
 * Two methods rather than one, because the distinction is forced by the wire
 * protocol rather than by taste: a migration file contains many statements and
 * must go through the simple query protocol, while bookkeeping queries take
 * parameters and must go through the extended one. `node-postgres` blurs this
 * (its `query` does both, depending on whether params are passed); PGlite does
 * not. Naming them separately means the same runner works against a real
 * Postgres connection and against the in-process Postgres used by the tests,
 * with no branching in the runner itself.
 */
export interface MigrationDriver {
  /** Run one or more statements with no parameters. */
  exec(sql: string): Promise<void>;
  /** Run a single parameterised statement and return its rows. */
  query<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>;
}

/**
 * Adapt a `node-postgres` client.
 *
 * Takes a single `Client`/`PoolClient` rather than a `Pool` deliberately:
 * migrations run inside explicit transactions, and a pool would be free to hand
 * different statements to different connections, which would silently break
 * both the transaction and the advisory lock.
 */
export interface PgLikeClient {
  query(sql: string, params?: readonly unknown[]): Promise<{ rows: unknown[] }>;
}

export function pgDriver(client: PgLikeClient): MigrationDriver {
  return {
    async exec(sql: string) {
      await client.query(sql);
    },
    async query<T>(sql: string, params?: readonly unknown[]) {
      const result = await client.query(sql, params);
      return result.rows as T[];
    },
  };
}

/** Adapt PGlite, used by the migration tests. */
export interface PgliteLike {
  exec(sql: string): Promise<unknown>;
  query(sql: string, params?: readonly unknown[]): Promise<{ rows: unknown[] }>;
}

export function pgliteDriver(db: PgliteLike): MigrationDriver {
  return {
    async exec(sql: string) {
      await db.exec(sql);
    },
    async query<T>(sql: string, params?: readonly unknown[]) {
      const result = await db.query(sql, params);
      return result.rows as T[];
    },
  };
}

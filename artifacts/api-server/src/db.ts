import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "@workspace/db";
import { describeTarget, resolveDatabaseUrl, resolveSsl } from "./dbConfig";

const { Pool } = pg;

/**
 * The one database connection pool for the process.
 *
 * "One" is load-bearing. The session store reuses this pool rather than opening its
 * own, because two pools against the same database previously exhausted connections and
 * made session saves hang silently until the container crashed — see the comment in
 * `integrations/auth/oidcAuth.ts`. It matters more on RDS than it did on Neon: an RDS
 * instance enforces a hard `max_connections` for its instance class, whereas Neon's
 * pooler absorbed the overflow. `lib/db` used to open a second, unused pool; it no
 * longer does.
 *
 * The decisions about WHICH database and WHETHER TLS is verified live in `dbConfig.ts`
 * as pure functions, so they can be tested without constructing a pool.
 */

const { connectionString, source } = resolveDatabaseUrl(process.env);
const { ssl, reason, warning } = resolveSsl(connectionString, process.env);

if (warning) console.warn(`[DB] ${warning}`);
console.log(
  `[DB] ${describeTarget(connectionString)} · source=${source} · tls=${reason}`,
);

export const pool = new Pool({
  connectionString,
  ssl,

  /*
   * Pool size is bounded by the DATABASE, not by this client.
   *
   * An RDS instance has a hard `max_connections` derived from its instance class, and
   * every client shares it: each Railway replica, every migration run, and anyone
   * connected with psql. What has to hold is
   *
   *     max × replicas  +  headroom for migrations and manual sessions  <  max_connections
   *
   * Neon's pooler used to absorb overflow, so this number could be wrong without
   * consequence. On RDS, exceeding the limit fails new connections outright with
   * "too many clients already", which presents as the whole API failing at once.
   */
  max: Number(process.env.DATABASE_POOL_MAX ?? 10),
  min: 2,

  /*
   * The previous 20 s idle timeout was tuned for Neon, which closed idle connections
   * after about five minutes and left the pool holding dead sockets — the symptom was
   * "socket hang up" and blank dashboard figures after a quiet period. RDS does not do
   * that, so connections can be held a little longer, which avoids paying for a fresh
   * TLS handshake on the first request after an idle spell.
   *
   * `keepAlive` stays on regardless of provider: the NAT devices between a container
   * and the database will still drop an idle TCP flow silently.
   */
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
  keepAlive: true,
  keepAliveInitialDelayMillis: 10_000,
});

/*
 * Without this, an unhandled 'error' event on an idle client takes the whole process
 * down. Log it and let the pool replace the connection.
 */
pool.on("error", (err: Error) => {
  console.error("[DB Pool] Idle client error — pool will reconnect:", err.message);
});

pool.on("connect", () => {
  if (process.env.NODE_ENV !== "production") {
    console.log("[DB Pool] New client connected");
  }
});

export const db = drizzle(pool, { schema });

import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { rowsOf } from "./dbRows";
import * as schema from "@workspace/db";
import {
  assertParseableConnectionString,
  describeTarget,
  resolveDatabaseUrl,
  resolveSsl,
} from "./dbConfig";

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

const url = resolveDatabaseUrl(process.env);

/*
 * Checked before the pool is constructed, so an unparseable string produces one readable
 * line rather than an ERR_INVALID_URL from inside an ESM import followed by a dozen
 * unrelated "Invalid URL" failures from every database call that follows it.
 */
assertParseableConnectionString(url.connectionString);

const { ssl, reason, caSource, warning } = resolveSsl(url.connectionString, process.env);

/*
 * Nothing here refuses to start except a completely absent connection string.
 *
 * An earlier version threw on a misconfigured environment variable, which stopped the
 * process booting and therefore stopped every deployment — including the deployment that
 * would have fixed the variable. On a platform that keeps the previous container alive,
 * that looks like "the site is up but my deploys do nothing", which is a genuinely
 * horrible thing to debug. Anything we can safely correct ourselves is corrected and
 * shouted about instead.
 */
if (url.warning) console.error(`[DB] ${url.warning}`);
if (warning) console.error(`[DB] ${warning}`);
console.log(
  `[DB] ${describeTarget(url.connectionString)} · source=${url.source} · tls=${reason}` +
    // Naming the trust anchor distinguishes "verified because someone configured it" from
    // "verified against the bundled Amazon authorities", which are debugged differently.
    (caSource ? ` · ca=${caSource}` : ""),
);
const connectionString = url.connectionString;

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

/**
 * Run a raw SQL query and return its ROWS.
 *
 * ## Why this exists
 *
 * `db.execute()` on `drizzle-orm/node-postgres` resolves to a **pg `QueryResult`** —
 * an object with `rows`, `rowCount`, `fields` — not an array. Twenty call sites wrote
 * the natural-looking thing instead:
 *
 *     const [countRow] = await db.execute(sql`SELECT COUNT(*) …`) as unknown as any[];
 *     const rows       = await db.execute(sql`SELECT …`) as unknown as any[];  // rows.map(…)
 *
 * Both crash on the first request, every request:
 *
 *     TypeError: (intermediate value) is not iterable     ← array-destructuring an object
 *     TypeError: rows.map is not a function               ← array method on an object
 *
 * PRODUCTION VERIFIED against the live database on 2026-09-09: `db.execute()` returns
 * `{ command, rowCount, oid, rows, fields, … }`, `Array.isArray` is false, and it has
 * no `Symbol.iterator`. Both errors above were reproduced verbatim.
 *
 * The reason this survived review, and the reason this helper is a function rather
 * than a convention: `as unknown as any[]` does not describe the value, it silences
 * the compiler's objection TO the value. The double cast exists precisely because a
 * single `as any[]` is not permitted — the type system said "that is not an array"
 * and was overruled twenty times. Every one of those endpoints was dead on arrival,
 * and one of them was the fraud review queue.
 *
 * So the shape is decided here, once, and nothing downstream needs to know what
 * driver is underneath. The shaping itself lives in `./dbRows` so it can be tested
 * without a database — this module opens a pool at import time.
 */
export async function executeRows<T = Record<string, any>>(
  query: Parameters<typeof db.execute>[0],
): Promise<T[]> {
  return rowsOf<T>(await db.execute(query));
}

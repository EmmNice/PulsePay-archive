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

const url = resolveDatabaseUrl(process.env);

assertParseableConnectionString(url.connectionString);

const { ssl, reason, caSource, warning } = resolveSsl(url.connectionString, process.env);

if (url.warning) console.error(`[DB] ${url.warning}`);
if (warning) console.error(`[DB] ${warning}`);
console.log(
  `[DB] ${describeTarget(url.connectionString)} · source=${url.source} · tls=${reason}` +
    (caSource ? ` · ca=${caSource}` : ""),
);
const connectionString = url.connectionString;

export const pool = new Pool({
  connectionString,
  ssl,

  max: Number(process.env.DATABASE_POOL_MAX ?? 10),
  min: 2,

  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
  keepAlive: true,
  keepAliveInitialDelayMillis: 10_000,
});

pool.on("error", (err: Error) => {
  console.error("[DB Pool] Idle client error — pool will reconnect:", err.message);
});

pool.on("connect", () => {
  if (process.env.NODE_ENV !== "production") {
    console.log("[DB Pool] New client connected");
  }
});

export const db = drizzle(pool, { schema });

export async function executeRows<T = Record<string, any>>(
  query: Parameters<typeof db.execute>[0],
): Promise<T[]> {
  return rowsOf<T>(await db.execute(query));
}

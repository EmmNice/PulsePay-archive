import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "@workspace/db";

const { Pool } = pg;

// PRIMARY_DATABASE_URL takes priority — it's a shared secret set to unify
// the development and production databases into one. Falls back to DATABASE_URL.
const connectionString = process.env.PRIMARY_DATABASE_URL || process.env.DATABASE_URL;

if (!connectionString) {
  throw new Error(
    "DATABASE_URL must be set. Did you forget to provision a database?",
  );
}

// ── Production-grade pool settings ───────────────────────────────────────────
// Tuned for a 24/7 Railway container connecting to Neon (serverless Postgres).
// Neon closes idle connections after ~5 min; keepAlive + short idleTimeoutMillis
// prevents the "socket hang up" errors that surface as 0/blank dashboard counts
// after an idle period.
export const pool = new Pool({
  connectionString,

  // Connection pool size: 2 always-ready + up to 10 under load.
  max: 10,
  min: 2,

  // Drop a connection from the pool after 20 s of idleness so Neon's
  // serverless idle-timeout (5 min) never catches us with a stale socket.
  idleTimeoutMillis: 20_000,

  // Fail fast if a new connection cannot be established within 10 s
  // (surfaces DB issues as clear errors rather than silent hangs).
  connectionTimeoutMillis: 10_000,

  // TCP keepalive packets prevent NAT/firewall devices on Railway / Neon's
  // network from silently dropping long-lived idle connections.
  keepAlive: true,
  keepAliveInitialDelayMillis: 10_000,
});

// ── Pool-level error handler ──────────────────────────────────────────────────
// Without this, an unhandled 'error' event on the pool crashes the Node process.
// Log the error and let the pool's built-in reconnect logic handle recovery.
pool.on("error", (err: Error) => {
  console.error("[DB Pool] Idle client error — pool will reconnect automatically:", err.message);
});

pool.on("connect", () => {
  // Emitted each time a new physical connection is established.
  // Useful for diagnosing connection-count issues in Railway logs.
  if (process.env.NODE_ENV !== "production") {
    console.log("[DB Pool] New client connected");
  }
});

export const db = drizzle(pool, { schema });

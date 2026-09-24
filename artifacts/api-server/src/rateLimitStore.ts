import type { Store, Options, ClientRateLimitInfo } from "express-rate-limit";

import { pool } from "./db.js";
import { recordProviderFailure } from "./providerDiag.js";

const TABLE = "rate_limit_hits";

let schemaReady: Promise<void> | null = null;

async function ensureSchema(): Promise<void> {
  if (!schemaReady) {
    schemaReady = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS ${TABLE} (
          key         TEXT PRIMARY KEY,
          hits        INTEGER NOT NULL DEFAULT 0,
          reset_at    TIMESTAMPTZ NOT NULL
        )
      `);
      await pool.query(`CREATE INDEX IF NOT EXISTS ${TABLE}_reset_at_idx ON ${TABLE} (reset_at)`);
    })().catch((err) => {
      schemaReady = null;
      throw err;
    });
  }
  return schemaReady;
}

async function sweep(): Promise<void> {
  await pool.query(`DELETE FROM ${TABLE} WHERE reset_at < now()`).catch(() => {});
}

let sweepTimer: NodeJS.Timeout | null = null;

export class PostgresRateLimitStore implements Store {
  private windowMs = 60_000;

  readonly prefix: string;

  readonly localKeys = false;

  constructor(prefix: string) {
    this.prefix = prefix;
  }

  init(options: Options): void {
    this.windowMs = options.windowMs;
    void ensureSchema().catch((err) =>
      console.error("[RateLimit] Could not ensure the shared counter table:", err?.message),
    );
    if (!sweepTimer) {
      sweepTimer = setInterval(() => void sweep(), 10 * 60_000);
      sweepTimer.unref();
    }
  }

  private k(key: string): string {
    return `${this.prefix}:${key}`;
  }

  async increment(key: string): Promise<ClientRateLimitInfo> {
    try {
      await ensureSchema();
      const { rows } = await pool.query<{ hits: number; reset_at: Date }>(
        `INSERT INTO ${TABLE} (key, hits, reset_at)
         VALUES ($1, 1, now() + ($2::bigint || ' milliseconds')::interval)
         ON CONFLICT (key) DO UPDATE SET
           hits = CASE WHEN ${TABLE}.reset_at < now() THEN 1 ELSE ${TABLE}.hits + 1 END,
           reset_at = CASE WHEN ${TABLE}.reset_at < now()
                           THEN now() + ($2::bigint || ' milliseconds')::interval
                           ELSE ${TABLE}.reset_at END
         RETURNING hits, reset_at`,
        [this.k(key), String(this.windowMs)],
      );
      const row = rows[0];
      if (!row) return { totalHits: 1, resetTime: new Date(Date.now() + this.windowMs) };
      return { totalHits: Number(row.hits), resetTime: new Date(row.reset_at) };
    } catch (err: any) {
      console.error("[RateLimit] Shared counter unavailable, allowing request:", err?.message);
      recordProviderFailure("rate-limit", `increment:${this.prefix}`, err);
      return { totalHits: 1, resetTime: new Date(Date.now() + this.windowMs) };
    }
  }

  async decrement(key: string): Promise<void> {
    try {
      await pool.query(
        `UPDATE ${TABLE} SET hits = GREATEST(0, hits - 1) WHERE key = $1 AND reset_at >= now()`,
        [this.k(key)],
      );
    } catch {
    }
  }

  async resetKey(key: string): Promise<void> {
    try {
      await pool.query(`DELETE FROM ${TABLE} WHERE key = $1`, [this.k(key)]);
    } catch {
    }
  }

  async get(key: string): Promise<ClientRateLimitInfo | undefined> {
    try {
      const { rows } = await pool.query<{ hits: number; reset_at: Date }>(
        `SELECT hits, reset_at FROM ${TABLE} WHERE key = $1 AND reset_at >= now()`,
        [this.k(key)],
      );
      const row = rows[0];
      return row ? { totalHits: Number(row.hits), resetTime: new Date(row.reset_at) } : undefined;
    } catch {
      return undefined;
    }
  }

  async resetAll(): Promise<void> {
    try {
      await pool.query(`DELETE FROM ${TABLE} WHERE key LIKE $1`, [`${this.prefix}:%`]);
    } catch {
    }
  }
}

export async function rateLimitCounterSnapshot(limit = 40): Promise<{
  tableExists: boolean;
  rows: { key: string; hits: number; resetAt: string }[];
  error?: string;
}> {
  try {
    await ensureSchema();
    const { rows } = await pool.query<{ key: string; hits: number; reset_at: Date }>(
      `SELECT key, hits, reset_at FROM ${TABLE} ORDER BY hits DESC, reset_at DESC LIMIT $1`,
      [limit],
    );
    return {
      tableExists: true,
      rows: rows.map((r) => ({
        key: r.key,
        hits: Number(r.hits),
        resetAt: new Date(r.reset_at).toISOString(),
      })),
    };
  } catch (err: any) {
    return { tableExists: false, rows: [], error: err?.message ?? "unknown" };
  }
}

export function sharedRateLimitStore(prefix: string): PostgresRateLimitStore {
  return new PostgresRateLimitStore(prefix);
}

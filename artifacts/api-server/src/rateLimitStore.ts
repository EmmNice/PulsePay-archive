/**
 * A rate-limit counter shared by every instance of the process.
 *
 * ## Why this exists
 *
 * Every limiter in security.ts used `express-rate-limit`'s default MemoryStore,
 * which counts hits in the memory of one Node process. The deployment runs more
 * than one instance, so the effective limit was `max × replicas`, and every
 * counter reset on every deploy and every restart.
 *
 * This was not visible in the code — each limiter reads as a correct, strict rule.
 * It surfaced only from outside, sending eight requests to a limit of five:
 *
 *     201 201 201 201 429 201 201 201
 *
 * One instance refused; the others still had budget. The rule said five per hour
 * and the platform delivered noticeably more than five per hour.
 *
 * What that weakened, in order of seriousness:
 *
 *   • `adminAuthLimiter` — 3 attempts per 15 minutes on admin sign-in, the
 *     strongest brute-force control on the most privileged account in the system.
 *   • `adminOtpLimiter` — 3 attempts per 10 minutes against a 6-digit admin OTP.
 *   • `authLimiter`, `registrationLimiter`, `otpLimiter`, `financialLimiter`.
 *
 * Per-ACCOUNT protections are unaffected, because those already live in the
 * database: `users.passwordAttempts` / `isLoginBlocked` for sign-in, and
 * `pinAttempts` / `accountLockedUntil` for the transaction PIN. Those are the
 * controls that stop one account being ground down. The IP layer is what stops a
 * single source working through many accounts, and that is the layer that was
 * being divided by the replica count.
 *
 * ## Design
 *
 * One table, one statement per hit. The increment is a single
 * `INSERT ... ON CONFLICT DO UPDATE ... RETURNING`, so concurrent requests across
 * any number of instances cannot lose a count — the same pattern the idempotency
 * layer uses for the same reason.
 *
 * `resetTime` is stored, not derived, so every instance agrees on when the window
 * ends rather than each computing its own from local wall-clock plus window.
 *
 * ## Failure mode
 *
 * If the database is unreachable, `increment` reports a single hit rather than
 * throwing. That is deliberate and it is the one place here that fails OPEN: a
 * rate limiter that returns 500 when its backing store blinks would take sign-in,
 * signup and payments down for everyone. The consequence of failing open is
 * bounded — the per-account DB lockouts still apply, and they are the controls
 * that actually protect an individual account.
 */
import type { Store, Options, ClientRateLimitInfo } from "express-rate-limit";

import { pool } from "./db.js";
import { recordProviderFailure } from "./providerDiag.js";

const TABLE = "rate_limit_hits";

let schemaReady: Promise<void> | null = null;

/**
 * Create the table on first use.
 *
 * Deploys do not run `drizzle-kit push`, so anything this file needs has to be
 * ensured at runtime — the same approach the other runtime migrations take.
 */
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
      // Sweeping expired rows keeps the table proportional to active clients
      // rather than to every IP that has ever made a request.
      await pool.query(`CREATE INDEX IF NOT EXISTS ${TABLE}_reset_at_idx ON ${TABLE} (reset_at)`);
    })().catch((err) => {
      // Reset so a later request retries rather than caching the failure forever.
      schemaReady = null;
      throw err;
    });
  }
  return schemaReady;
}

/** Remove windows that have already ended. Cheap, and bounded by the index. */
async function sweep(): Promise<void> {
  await pool.query(`DELETE FROM ${TABLE} WHERE reset_at < now()`).catch(() => {});
}

let sweepTimer: NodeJS.Timeout | null = null;

export class PostgresRateLimitStore implements Store {
  /** Window length in ms, taken from the middleware's own options. */
  private windowMs = 60_000;

  /**
   * Namespace so two limiters cannot share a counter.
   *
   * Part of the `Store` contract: express-rate-limit reads it to avoid raising a
   * false double-count warning when the same client key legitimately appears under
   * two different prefixes.
   */
  readonly prefix: string;

  /**
   * False, and this is the whole point of the module.
   *
   * `localKeys: true` is what a MemoryStore reports — "counts here do not affect
   * other instances". Declaring it false states that this store is authoritative
   * across every replica.
   */
  readonly localKeys = false;

  constructor(prefix: string) {
    this.prefix = prefix;
  }

  init(options: Options): void {
    this.windowMs = options.windowMs;
    void ensureSchema().catch((err) =>
      console.error("[RateLimit] Could not ensure the shared counter table:", err?.message),
    );
    // One sweeper per process is plenty; the DELETE is idempotent across instances.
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
      /*
       * One atomic statement decides both the count and the window.
       *
       * The ON CONFLICT branch either continues the current window (incrementing)
       * or, when the stored window has already ended, starts a new one — so an
       * expired row is reused rather than needing a separate delete, and two
       * instances racing on the same key cannot both "start" a window.
       */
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
      /*
       * Fail OPEN — see the failure-mode note in the module docblock — but never
       * silently.
       *
       * A rate limiter that has quietly stopped limiting looks identical from the
       * outside to one that is working, which is precisely how the per-process
       * MemoryStore went unnoticed. Recording the reason where an admin can read it
       * over HTTP is what makes "are the limits actually in force?" answerable
       * without shell access.
       */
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
      /* best effort — a missed decrement only makes the limit slightly stricter */
    }
  }

  async resetKey(key: string): Promise<void> {
    try {
      await pool.query(`DELETE FROM ${TABLE} WHERE key = $1`, [this.k(key)]);
    } catch {
      /* best effort */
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
      /* best effort */
    }
  }
}

/**
 * What the shared counter currently holds, for the admin diagnostic.
 *
 * Exists because "is the rate limiting working?" could not be answered from
 * outside. Two very different faults produce the same symptom of requests getting
 * through — the counter not being shared between instances, and the client key not
 * being stable — and telling them apart requires seeing the keys. A key that
 * appears once per request means the key is unstable; a key whose count is lower
 * than the number of requests sent means the store is not shared.
 *
 * Returns keys, not request contents. An IP is already visible to the admin in
 * `security_events`, so this exposes nothing new to an authenticated admin.
 */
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

/**
 * Build a store for one named limiter.
 *
 * The prefix is required rather than optional: two limiters sharing a namespace
 * would silently pool their counters, so a customer hitting the login limit would
 * consume the signup budget too.
 */
export function sharedRateLimitStore(prefix: string): PostgresRateLimitStore {
  return new PostgresRateLimitStore(prefix);
}

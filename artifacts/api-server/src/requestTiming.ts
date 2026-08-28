/**
 * How long each request took, and which endpoints are the slowest.
 *
 * ## Why this exists
 *
 * There was no HTTP timing of any kind: no morgan, no pino-http, no `X-Response-Time`, no
 * `Date.now()` deltas around handlers. Provider calls were timed and cron jobs were timed,
 * but the thing customers actually wait for was not. So "the app feels slow" could not be
 * turned into "this endpoint takes 3 seconds", and no optimisation could be shown to have
 * worked.
 *
 * That is the first thing to fix in any performance effort, because everything else is
 * guesswork without it. Deliberately built here rather than added as a dependency: what is
 * needed is a duration, a route label and a rolling summary, and a logging framework would
 * bring a per-request log line for every health check as well.
 *
 * ## What it deliberately does not record
 *
 * No query strings, no bodies, no headers, no user ids. A request URL in this product can
 * contain an account number (`/api/transfers/resolve-account?...`), a user id, or a card
 * reference. Timing data gets read casually and kept for a long time, so it holds only the
 * ROUTE PATTERN — `/api/admin/users/:userId/...`, never the populated path.
 */
import type { Request, Response, NextFunction } from "express";

/**
 * Slower than this and the request is logged individually.
 *
 * 1000 ms is chosen against the product's own worst case rather than a general rule: a
 * customer on 3G already spends a second or more on the network, so anything where OUR
 * share exceeds a second is the dominant cost and worth a line in the log.
 */
const SLOW_REQUEST_MS = Number(process.env.SLOW_REQUEST_LOG_MS ?? 1000);

/** Rolling window per route. Bounded — see `MAX_TRACKED_ROUTES`. */
interface RouteStats {
  count: number;
  totalMs: number;
  maxMs: number;
  /** Requests over the slow threshold. */
  slow: number;
  /** 5xx responses, so a slow endpoint and a broken one are distinguishable. */
  errors: number;
  lastMs: number;
}

/**
 * Cap on distinct route labels held in memory.
 *
 * The label is derived from Express's matched route, not the raw URL, so cardinality is
 * naturally the size of the route table (~230). The cap exists for the case where a label
 * cannot be resolved and falls back to something more variable — an unbounded map keyed on
 * anything request-derived is a memory-exhaustion vector.
 */
const MAX_TRACKED_ROUTES = 500;

const stats = new Map<string, RouteStats>();

/**
 * The route PATTERN for a request, never the populated path.
 *
 * `req.route?.path` is only set once a handler has matched, and it is relative to any
 * router it lives on, so `req.baseUrl` is prepended. When nothing matched — a 404, or an
 * error thrown in middleware before routing — there is no pattern to report, and the raw
 * path is NOT used as a substitute: it is exactly the case where the URL is most likely to
 * be attacker-shaped, and it would blow the cardinality cap.
 */
function routeLabel(req: Request): string {
  const pattern = (req as any).route?.path;
  if (typeof pattern === "string" && pattern.length > 0) {
    return `${req.method} ${req.baseUrl ?? ""}${pattern}`;
  }
  return `${req.method} <unmatched>`;
}

export function requestTiming(req: Request, res: Response, next: NextFunction): void {
  // Monotonic, so a clock adjustment cannot produce a negative or absurd duration.
  const startedAt = process.hrtime.bigint();

  res.on("finish", () => {
    const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
    const label = routeLabel(req);

    let entry = stats.get(label);
    if (!entry) {
      if (stats.size >= MAX_TRACKED_ROUTES) {
        // Drop the oldest label rather than grow without bound. Map preserves
        // insertion order, so the first key is the oldest.
        const oldest = stats.keys().next().value;
        if (oldest !== undefined) stats.delete(oldest);
      }
      entry = { count: 0, totalMs: 0, maxMs: 0, slow: 0, errors: 0, lastMs: 0 };
      stats.set(label, entry);
    }

    entry.count += 1;
    entry.totalMs += ms;
    entry.lastMs = ms;
    if (ms > entry.maxMs) entry.maxMs = ms;
    if (res.statusCode >= 500) entry.errors += 1;

    if (ms >= SLOW_REQUEST_MS) {
      entry.slow += 1;
      /*
       * Logged with the route pattern and the status, and nothing else. Enough to find the
       * endpoint; not enough to reconstruct who made the request or what they sent.
       */
      console.warn(
        `[Slow] ${label} took ${Math.round(ms)}ms (status ${res.statusCode})`,
      );
    }
  });

  next();
}

export interface RouteTimingReport {
  route: string;
  count: number;
  averageMs: number;
  maxMs: number;
  lastMs: number;
  slowCount: number;
  errorCount: number;
}

/**
 * The slowest routes since this process started, worst average first.
 *
 * Average rather than total, because total just ranks by popularity — `/api/wallet` would
 * always top it. Average is what identifies an endpoint that is slow per call, which is
 * what a customer experiences. `maxMs` is kept alongside it because an endpoint that is
 * usually fast and occasionally terrible is a different problem from one that is uniformly
 * slow, and averages hide that.
 */
export function timingReport(limit = 30): RouteTimingReport[] {
  return [...stats.entries()]
    .map(([route, s]) => ({
      route,
      count: s.count,
      averageMs: Math.round((s.totalMs / s.count) * 10) / 10,
      maxMs: Math.round(s.maxMs),
      lastMs: Math.round(s.lastMs),
      slowCount: s.slow,
      errorCount: s.errors,
    }))
    .sort((a, b) => b.averageMs - a.averageMs)
    .slice(0, limit);
}

/** Total requests observed, for context on how meaningful the averages are. */
export function timingTotals(): { routes: number; requests: number; slow: number } {
  let requests = 0;
  let slow = 0;
  for (const s of stats.values()) {
    requests += s.count;
    slow += s.slow;
  }
  return { routes: stats.size, requests, slow };
}

/** Test seam — the map is process-global. */
export function __resetTimingForTests(): void {
  stats.clear();
}

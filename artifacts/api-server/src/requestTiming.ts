import type { Request, Response, NextFunction } from "express";

const SLOW_REQUEST_MS = Number(process.env.SLOW_REQUEST_LOG_MS ?? 1000);

interface RouteStats {
  count: number;
  totalMs: number;
  maxMs: number;
  slow: number;
  errors: number;
  lastMs: number;
}

const MAX_TRACKED_ROUTES = 500;

const stats = new Map<string, RouteStats>();

function routeLabel(req: Request): string {
  const pattern = (req as any).route?.path;
  if (typeof pattern === "string" && pattern.length > 0) {
    return `${req.method} ${req.baseUrl ?? ""}${pattern}`;
  }
  return `${req.method} <unmatched>`;
}

export function requestTiming(req: Request, res: Response, next: NextFunction): void {
  const startedAt = process.hrtime.bigint();

  res.on("finish", () => {
    const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
    const label = routeLabel(req);

    let entry = stats.get(label);
    if (!entry) {
      if (stats.size >= MAX_TRACKED_ROUTES) {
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

export function timingTotals(): { routes: number; requests: number; slow: number } {
  let requests = 0;
  let slow = 0;
  for (const s of stats.values()) {
    requests += s.count;
    slow += s.slow;
  }
  return { routes: stats.size, requests, slow };
}

export function __resetTimingForTests(): void {
  stats.clear();
}

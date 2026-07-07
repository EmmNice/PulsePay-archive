---
name: Railway boot reliability
description: Why the server must open its port before heavy DB startup tasks, and the Railway health-check/restart-policy settings that prevent permanent downtime.
---

# Railway boot reliability

**Rule:** `httpServer.listen()` must open the port BEFORE running heavy DB startup
work (schema healing, demo-data cleanup, wallet heal, admin/seed sync). Only the
schema-healing step runs pre-listen, bounded by `withTimeout(..., 30s)`; everything
else runs in `runStartupMaintenance()` inside the listen callback, each task in its
own try/catch (non-fatal). Schema healing is de-duplicated with a single-flight
guard (`healSchemaOnce`) so a pre-listen timeout can never cause overlapping DDL.

**Why:** If all startup DB tasks run before `listen()`, a cold/slow Neon database
delays the port opening. Railway's health check can't connect → marks the service
unhealthy → restarts it → same slow boot → after `restartPolicyMaxRetries` it
**gives up and the service stays down until a manual restart in the Railway
dashboard.** That was the real cause of the "site shows a Railway error until I
restart it" reports.

**How to apply:**
- Keep the health-check path DB-free: `/api/health` returns `{status:"ok"}` with no
  DB query. `/health` (with a `SELECT 1` DB ping) still exists for deeper checks but
  must NOT be the Railway `healthcheckPath` — a brief DB hiccup would fail liveness
  and trigger a restart loop.
- `railway.toml` and `railway.json` must agree: `healthcheckPath = /api/health`,
  `restartPolicyMaxRetries = 10` (a low value like 5 makes transient failures
  permanent), `healthcheckTimeout = 300`.
- Railway's `startCommand` (in railway.json/toml) OVERRIDES the Dockerfile `CMD`.
  Do NOT run `drizzle-kit push` at boot — in a non-TTY container it can block on an
  interactive prompt and hang forever. Prod schema changes go through
  `ensureNewColumns()` (idempotent ALTER TABLE ... ADD COLUMN IF NOT EXISTS).
- Trade-off accepted: on an extreme (>30s) cold DB, the server may accept traffic a
  moment before schema healing finishes; schema-sensitive routes could return a
  handled error briefly. This is intentional — availability over a hung boot.

**True platform-down page:** if the Railway container is fully down, nothing it
serves can respond, so a branded "we'll be right back" page for total outage needs
a proxy/CDN in front of the domain (e.g. Cloudflare custom error page). Not solvable
from within the container.

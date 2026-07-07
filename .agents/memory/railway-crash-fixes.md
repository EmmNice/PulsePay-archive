---
name: Railway crash fixes
description: Root causes of the Railway production server freeze/crash and what was done to fix them
---

# Railway Production Crash — Root Causes & Fixes

## Symptoms
- Memory fine (~50MB), CPU drops to 0%, response times spike to 15s, then 100% 5xx
- Last successful requests: GET /api/wallet and GET /api/notifications
- Minified stack from dist/index.cjs dumped to console at crash

## Root Causes Fixed

### 1. GET /api/wallet — no try/catch (server/routes.ts)
`getOrCreateWallet()` awaited with zero error handling. Any DB error became an unhandled rejection → Node 15+ terminates process. Fixed: wrapped in try/catch returning 500.

### 2. GET /api/wallet/searchUsers, GET /api/transactions/list, GET /api/subscriptions/list
Same bare-await pattern, all fixed with try/catch.

### 3. processRecurringPayments setInterval (server/routes.ts ~line 502)
`setInterval(() => storage.processRecurringPayments(), ...)` — async function called in interval with no rejection handler. If it throws at any point (e.g. 3am), unhandled rejection → crash. Fixed: `.catch()` on both the boot call and interval call.

### 4. Two session store connection pools (server/integrations/auth/oidcAuth.ts)
connect-pg-simple was creating its own pg pool via `conString`. Combined with the main drizzle pool (max:10), connection limit on Neon was hit → session saves hung → Railway killed process. Fixed: pass `pool` from db.ts directly to `new pgStore({ pool })`.

### 5. req.session.save() hung forever (server/localAuth.ts)
When DB was overloaded, session save callback never fired. Request hung indefinitely. Fixed: saveSession() helper with 5s timeout; returns "ok"|"error"|"timeout"; login returns 503 on failure instead of success.

### 6. resave:true (server/integrations/auth/oidcAuth.ts)
Every API request re-wrote the full session to the DB. Fixed: resave:false.

### 7. No global unhandledRejection handler (server/index.ts)
Any future missed case would terminate the process. Fixed: process.on("unhandledRejection") + process.on("uncaughtException") at top of index.ts — logs error, keeps process alive.

**Why:** Node.js 15+ changed default unhandled rejection behaviour from a warning to process termination. Any async function called without .catch() or try/catch that throws will kill the server.

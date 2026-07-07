---
name: PulsePay migration notes
description: Key decisions and quirks from porting PulsePay into the pnpm workspace structure
---

# PulsePay Migration Notes

**Why:** Port of the original Express + React app into the multi-artifact workspace.

## Architecture decisions

- Backend uses `registerRoutes(httpServer, app)` pattern — kept as-is (too complex to refactor to Router). Wired into `artifacts/api-server/src/app.ts` via async IIFE.
- Frontend keeps its own fetch layer (`lib/queryClient.ts`) — OpenAPI spec/codegen skipped due to app size (7000+ line routes.ts, 30+ pages).
- `shared/routes.ts` was duplicated: server-side copy at `artifacts/api-server/src/shared-routes.ts` (uses `zod/v4`, no drizzle schema imports), frontend copy at `artifacts/pulsepay-web/src/lib/api-routes.ts` (uses plain `zod`, all types replaced with `z.any()`).
- `shared/models/auth.ts` and `shared/models/chat.ts` copied to `lib/db/src/schema/models/` and exported from `@workspace/db`.

## esbuild external list additions

Added to `artifacts/api-server/build.mjs` external array: `pg`, `pg-pool`, `pg-types`, `ws`, `zod`, `zod/v4`.

## Tailwind v3 setup

Frontend uses Tailwind v3 (not v4). vite.config.ts uses `css.postcss.plugins` with `tailwindcss` + `autoprefixer` (no `@tailwindcss/vite`). `server.fs.strict: false` needed for attached_assets.

## Key deps added to api-server

bcryptjs, connect-pg-simple, express-session, express-rate-limit, memorystore, multer, passport, passport-local, p-limit, p-retry, memoizee, web-push, openid-client, date-fns, @google/genai, ws, pg, zod + all their @types packages.

## Dynamic import fix

`oidcAuth.ts` had `await import("@shared/models/auth")` (dynamic) — changed to `await import("@workspace/db")`.

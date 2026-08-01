# PulsePay

A Nigerian fintech platform for wallet management, bill payments, virtual cards, bank transfers, and KYC — built with Express + React.

## Run & Operate

- `pnpm --filter @workspace/api-server run dev` — run the API server (dev, port 8080)
- `pnpm --filter @workspace/pulsepay-web run dev` — run the React frontend (dev, port 25426)
- `pnpm run typecheck` — full typecheck across all packages
- `pnpm run build` — typecheck + build all packages
- `pnpm --filter @workspace/db run push` — push DB schema changes (dev only)

## Stack

- pnpm workspaces, Node.js 20, TypeScript 5.9
- API: Express 5 (`artifacts/api-server`)
- Frontend: React + Vite + Tailwind v3 (`artifacts/pulsepay-web`)
- Mobile: Expo (`artifacts/pulsepay-mobile`)
- DB: PostgreSQL + Drizzle ORM (`lib/db`)
- Auth: Passport (local) + OIDC
- Payments: Monnify (virtual accounts, BVN), Paystack (card/NIN), Allawee (virtual cards), 9PSB WAAS (disbursements)
- Build: esbuild (ESM bundle for API), Vite (frontend)
- Deploy: Railway (nixpacks)

## Where things live

- `artifacts/api-server/src/routes/routes.ts` — all API route handlers (~7000 lines)
- `artifacts/api-server/src/payment/` — payment abstraction layer (PaymentService, adapters)
- `artifacts/api-server/src/psb-waas.ts` — 9PSB WAAS raw client
- `artifacts/api-server/src/static.ts` — production static file serving
- `lib/db/src/schema/` — Drizzle schema (source of truth for DB)
- `railway.toml` — Railway build + deploy config

## Architecture decisions

- Static frontend is built by Vite into `artifacts/pulsepay-web/dist/public`, then copied into `artifacts/api-server/dist/public` by the Railway build command; Express serves it via `serveStatic()`.
- `serveStatic` is called when `dist/public` exists (not gated on `NODE_ENV`) — this is intentional because Railway doesn't auto-set `NODE_ENV=production`.
- Payment routing is abstracted behind `PaymentService` + adapter pattern; never import adapters directly.
- 9PSB WAAS handles disbursements only — virtual accounts stay on Monnify until 9PSB's VA product is integrated.

## Required env vars

- `DATABASE_URL` — Postgres connection string
- `SESSION_SECRET` — Express session secret
- `PORT` — port to listen on (set by Railway/Replit automatically)

## User preferences

_Populate as you build — explicit user instructions worth remembering across sessions._

## Gotchas

- `NODE_ENV` must be `production` on Railway or `dist/public` must exist for static serving to activate. Added to `railway.toml [deploy.envs]` as belt-and-suspenders.
- Tailwind v3 (not v4): vite.config.ts uses `css.postcss.plugins` with `tailwindcss` + `autoprefixer`.
- `serveStatic` throws if `dist/public` is missing — app.ts now checks existence before calling it.

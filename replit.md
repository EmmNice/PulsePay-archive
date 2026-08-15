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
- Payments: 9PSB WAAS (wallets/NUBANs, BVN+NIN identity, disbursements, transaction verification), Allawee (virtual cards), Flutterwave (fallback: card/ATM funding + bills)
- Build: esbuild (ESM bundle for API), Vite (frontend)
- Deploy: Railway (nixpacks)

## Where things live

- `artifacts/api-server/src/routes/routes.ts` — all API route handlers (~7000 lines)
- `artifacts/api-server/src/payment/` — payment abstraction layer (PaymentService, adapters)
- `artifacts/api-server/src/psb-waas.ts` — 9PSB WAAS raw client
- `artifacts/api-server/src/flutterwave.ts` — Flutterwave v3 client (card funding + bills)
- `artifacts/api-server/src/bills.ts` — bill provider dispatcher (9PSB primary → Flutterwave fallback)
- `artifacts/api-server/src/transfers.ts` — outbound transfer seam (9PSB only)
- `artifacts/api-server/src/documentStorage/` — object storage for KYC identity documents (S3 + local-disk adapters). NOT `src/storage.ts`, which is the database repository.
- `artifacts/api-server/src/migrate_provider_rename.ts` — provider-neutral column renames
- `artifacts/api-server/src/migrate_kyc_docs_to_s3.ts` — one-off backfill of pre-S3 documents; built as its own entry point, never run at boot
- `artifacts/api-server/src/static.ts` — production static file serving
- `lib/db/src/schema/` — Drizzle schema (source of truth for DB)
- `railway.toml` — Railway build + deploy config

## Architecture decisions

- Static frontend is built by Vite into `artifacts/pulsepay-web/dist/public`, then copied into `artifacts/api-server/dist/public` by the Railway build command; Express serves it via `serveStatic()`.
- `serveStatic` is called when `dist/public` exists (not gated on `NODE_ENV`) — this is intentional because Railway doesn't auto-set `NODE_ENV=production`.
- Payment routing is abstracted behind `PaymentService` + adapter pattern; never import adapters directly.
- **Single banking provider.** 9PSB is the only banking provider: wallets/NUBANs (`open_wallet`), BVN + NIN identity (`identity/initiate`), outbound transfers (`wallet_other_banks`), and transaction verification (`wallet_requery`). Monnify and Paystack were removed entirely on 2026-08-12.
- **Flutterwave is a deliberately-scoped fallback.** Authorized ONLY for (a) card/ATM wallet funding and (b) bill payments. Never route virtual accounts, identity, or outbound transfers to it — `FlutterwaveAdapter` throws `UnsupportedOperationError` for all of those on purpose.
- **Bills failover is narrow.** `bills.ts` tries 9PSB VAS first and falls back to Flutterwave ONLY when 9PSB returns `unconfigured` (proving no vend was attempted). `pending` never falls back — that would double-spend.
- **Zero-trust settlement.** A valid webhook signature proves authenticity, not settlement. Wallet credits require an independent server-to-server verify plus an exact amount match in integer kobo.
- **Provider-neutral ledger columns.** `gateway_transaction_reference`, `gateway_reference`, `identity_status`, `wallet_account_reference`. Renames are applied by `migrate_provider_rename.ts`, which MUST run before `drizzle-kit push` (push would otherwise drop-and-recreate the columns and lose history).
- **Identity documents go to object storage, not the filesystem.** Uploads are buffered in memory by multer and handed to `StorageService`, which writes to S3 under `kyc-docs/<userId>/<uuid>.<ext>`. `users.kyc_doc_path` holds that key. Reads go through `GET /api/kyc/docs/:token`, which streams the bytes after re-checking ownership against the database — deliberately NOT a pre-signed URL, because a pre-signed URL would bypass the ownership check and the `idor_attempt` audit event.
- **Two generations of `kyc_doc_path` both resolve.** A value containing a slash is a storage key; a bare filename is a pre-migration multer name and is resolved to `kyc-docs/<filename>`. When S3 is active and the object is absent, reads fall through to local disk. That read-through is what makes the S3 cutover safe to deploy without sequencing it against the backfill — it is not a permanent fix, so run the backfill.

## Required env vars

- `DATABASE_URL` — Postgres connection string
- `SESSION_SECRET` — Express session secret
- `PORT` — port to listen on (set by Railway/Replit automatically)

Provider credentials:
- `PSB_WAAS_USERNAME`, `PSB_WAAS_PASSWORD`, `PSB_WAAS_CLIENT_ID`, `PSB_WAAS_CLIENT_SECRET`, `PSB_BASE_URL` — 9PSB WAAS (primary)
- `PSB_VAS_API_KEY`, `PSB_VAS_SECRET_KEY` — 9PSB VAS (bills)
- `FLW_SECRET_KEY` — Flutterwave card funding + bills fallback
- `FLW_SECRET_HASH` — **required** to authenticate Flutterwave webhooks. Without it every webhook is rejected and card funding never settles.
- `ALLAWEE_API_KEY` — virtual cards
- `BILL_PROVIDER` — `auto` (default: 9PSB → Flutterwave), `9psb`, or `flutterwave`

Document storage (KYC identity documents):
- `KYC_S3_BUCKET` — **required in production.** Without it documents go to the container filesystem, which Railway destroys on every deploy. Aliases accepted: `S3_BUCKET`, `AWS_S3_BUCKET`, `DOCUMENTS_S3_BUCKET`, `S3_BUCKET_NAME`.
- `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` — credentials. `KYC_S3_*` prefixed aliases also work; the legacy `AWS_ACCESS_KEY` / `AWS_SECRET_KEY` spellings are accepted but reported as a near-miss.
- `KYC_S3_REGION` — defaults to `AWS_REGION`, then `us-east-1`. A bucket in another region fails with a 301 that names this variable.
- `KYC_S3_SSE` — server-side encryption, defaults to `AES256`. `aws:kms` with `KYC_S3_KMS_KEY_ID` for a CMK; `none` to disable.
- `KYC_S3_ENDPOINT` + `S3_FORCE_PATH_STYLE` — for S3-compatible stores (R2, MinIO). Path style defaults on when an endpoint is set.
- `DOCUMENT_STORAGE` — `s3` or `local`. Unset is correct: S3 is used automatically as soon as a bucket is configured.
- `DOCUMENT_STORAGE_LOCAL_ROOT` — where the local-disk provider writes. Defaults to `<cwd>/uploads`. Only useful to point at a mounted volume, or in tests.

## User preferences

_Populate as you build — explicit user instructions worth remembering across sessions._

## Gotchas

- `NODE_ENV` must be `production` on Railway or `dist/public` must exist for static serving to activate. Added to `railway.toml [deploy.envs]` as belt-and-suspenders.
- Tailwind v3 (not v4): vite.config.ts uses `css.postcss.plugins` with `tailwindcss` + `autoprefixer`.
- `serveStatic` throws if `dist/public` is missing — app.ts now checks existence before calling it.
- **OPEN GAP: 9PSB inbound bank-transfer notifications are not implemented.** 9PSB's credit-notification contract (payload, auth, status enum) has not been supplied, and this repo's rule is to never invent provider fields. Until it is provided, bank-transfer funding cannot settle via push. `psb-waas.ts` has `notificationRequery` / `walletRequery` / `walletTransactions` available for a polling reconciler, but they are not yet wired. See the comment block above `/api/webhooks/flutterwave` in routes.ts.
- Card funding uses Flutterwave's hosted checkout (`POST /v3/payments`), so the client only opens a URL — no gateway SDK is embedded in the web or mobile app.
- **`src/storage.ts` and `src/documentStorage/` are different things.** The first is the database repository (`storage.getAllControls()`); the second is object storage for documents. A directory named `storage/` next to `storage.ts` resolves to the FILE, so the directory could not be named the obvious thing.
- **`KYC_S3_BUCKET` missing in production is silent data loss, not a degraded feature.** Uploads succeed, the row is written, the review queue looks healthy, and the evidence is gone by the time an admin opens it. Three places report it: `/api/diag/readiness` (blocking), `/api/admin/diag/security-config` (worded as data loss), and a startup warning. `POST /api/admin/diag/storage/self-test` proves the bucket is actually writable, which no configuration check can.

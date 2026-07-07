---
name: Compliance Infrastructure
description: CBN/NFIU compliance layer — schema, service, admin routes, and Admin UI tabs
---

## What was built

**Schema additions (shared/models/auth.ts)**
- `riskRating` TEXT DEFAULT 'LOW' on users
- `failedVerificationCount` INTEGER DEFAULT 0 on users

**New tables (shared/schema.ts + server/index.ts migrations)**
- `compliance_audit_logs` — immutable (Postgres DENY rules via `CREATE OR REPLACE RULE deny_audit_mutation/deny_audit_delete`)
- `compliance_documents` — Document Vault metadata; seeded with 3 default docs on first boot

**Why DO $$ blocks don't work:** The node-postgres driver rejects `DO $$...END $$` blocks in query strings because `$` is interpreted as a parameter prefix. Use `CREATE OR REPLACE RULE` (idempotent) instead. Never use `DO $$` in migration strings.

**Compliance service (server/compliance.ts)**
- `logComplianceAudit()` — insert-only, wraps compliance_audit_logs
- `handleVerificationFailure()` — uses SELECT FOR UPDATE, auto-blocks at 3 failures, logs CRITICAL
- `applyComplianceRisk()` — derives risk_rating from BVN/NIN/KYC tier; skips BLOCKED users
- `enforceComplianceLimits()` — middleware; fails OPEN on error (supplementary to KYC limits which fail closed)

**Webhook integration**
- Allawee webhook: `setImmediate` compliance logging; calls `handleVerificationFailure` on `customer.kyc.rejected`
- Monnify: logs via `logComplianceAudit` inside existing setImmediate block

**Admin API routes (all super-admin gated, /api/admin/compliance/*)**
- `GET /users` — paginated compliance user list with risk stats
- `PATCH /users/:id/override` — manual risk_rating override + compliance audit log
- `GET /audit-logs` — paginated compliance_audit_logs with optional actionType filter
- `GET /transactions` — risk-flagged transaction ledger (CTE deduplicated aggregation)
- `GET /str-export?format=json|csv` — NFIU-format STR report with CSV export
- `GET /documents` + `POST /documents` — Document Vault CRUD (super-admin only)

**db.execute pattern** — `db.execute(sql\`...\`) as unknown as any[]` — rows are directly in the returned array, NOT in a `.rows` property. `const [row] = await db.execute(...) as unknown as any[]` gives the first row.

**Admin UI (client/src/components/admin/ComplianceTabs.tsx)**
4 components: `ComplianceTab`, `TxMonitorTab`, `DocVaultTab`, `StrReportTab`

**Admin.tsx additions**
- AdminTab type extended with: `compliance | tx-monitor | doc-vault | str-report`
- All 4 tabs are super-admin only; icons: ShieldAlert, Activity, Database, AlertOctagon

**Security events added to SecurityEventType**: `compliance_override` (high), `str_export` (medium)

## Boot ordering constraint
Compliance column migrations (`risk_rating`, `failed_verification_count`) MUST run in `runMigrations()` in `server/index.ts` BEFORE `ensureSuperAdmin()` and `ensureAdminAccount()`. Adding them only to `registerRoutes()` causes "column does not exist" errors because those admin-init functions call drizzle with the new schema before registerRoutes runs.

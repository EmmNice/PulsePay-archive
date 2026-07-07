---
name: RBAC role system
description: Finance/Support admin roles — how they're assigned, gated, and what they control
---

## Roles
- `isFinanceAdmin` — read/write access to revenue analytics and balance-adjustment routes
- `isSupportAdmin` — access to support chat admin routes (in addition to isAdmin)
- Both are columns on the `users` table in `shared/models/auth.ts`

## Middleware (server/routes.ts)
- `isFinanceAdminMiddleware` — passes if `isSuperAdmin` OR `isFinanceAdmin`; logs `admin_forbidden` event on rejection
- `isSupportAdminMiddleware` — passes if `isSuperAdmin` OR `isAdmin` OR `isSupportAdmin`

## Route gates added
- `PATCH /api/admin/users/:userId/balance` — now requires isFinanceAdminMiddleware (in addition to isAdminMiddleware)
- `GET /api/admin/revenue` — requires isFinanceAdminMiddleware
- `GET /api/admin/revenue/analytics` — requires isFinanceAdminMiddleware

## Assignment
- Via invite: `POST /api/admin/invites` now accepts roles `finance_admin` and `support_admin`
- Accept invite sets matching flags on the user row
- Direct assignment: `PATCH /api/admin/users/:userId/rbac` (super-admin only) — sets `isFinanceAdmin` / `isSupportAdmin`

**Why:** Revenue data and balance manipulation are the highest-risk admin operations. Separation of duties means a support admin can't accidentally (or maliciously) move money.

**How to apply:** Any new route dealing with financial data or wallet mutations should add `isFinanceAdminMiddleware` after `isAdminMiddleware`.

---
name: Admin gate fix
description: Frontend admin check must allow both isAdmin and isSuperAdmin users
---

Frontend check: `if (!user?.isAdmin && !user?.isSuperAdmin)` — original `!user?.isAdmin` blocked super admins.

Backend `isAdminMiddleware` allows by userId === SUPER_ADMIN_ID OR isAdmin in DB.
`ensureSuperAdmin()` in index.ts auto-sets isAdmin+isSuperAdmin flags for the super admin user on every startup.

**Why:** Super admin is identified by user ID in the backend but needed explicit DB flags for frontend checks.
**How to apply:** Any new admin-gated frontend page must check both fields.

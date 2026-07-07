---
name: Dual-auth userId resolution
description: Middlewares/handlers must read req.localUser?.id (local email/pw) before req.user.claims.sub (OIDC), or checks silently no-op for ALL local users
---

PulsePay has **two** auth providers: Replit OIDC (id at `req.user.claims.sub` / `req.user.id`) and local email/password (id at `req.localUser.id`). `isAuthenticated`/`getUserId` already handle both.

The trap: any **separately written** middleware or handler that re-derives the user id from only the OIDC shape will find **nothing** for every local-auth user — and if its check is "skip when no id" (e.g. KYC limits), the control becomes a **silent no-op for the entire local user base**, not an error.

**Why:** `enforceKycLimits` read only `req.user.claims.sub`/`req.user.id`, so daily outflow limits AND the CBN 24h reactivation cap were unenforced for every local-auth user — an effective-Critical bypass that produced no errors or logs.
**How to apply:** In any code that needs the caller's id, resolve it the same way `getUserId` does — `req.localUser?.id` first, then the OIDC fields — or just call `getUserId(req)`. Never hand-roll OIDC-only id extraction. Also prefer **fail-closed** (503/deny) over skip when the id/limit can't be resolved for a financial control.

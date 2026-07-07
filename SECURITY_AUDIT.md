# PulsePay — Pre-Launch Security Audit

**Application:** PulsePay digital wallet (React + Express + Drizzle + Neon Postgres)
**Audit date:** June 25, 2026
**Scope:** Authentication, device binding, money-movement (wallet / refund / vault), KYC limits, RBAC, support, password reset, webhooks.
**Status of this report:** All Critical / High / Medium findings have been **fixed and verified**. Two independent architectural reviews of the fixes returned PASS.

---

## Executive Summary

A full audit of the money-movement and auth paths surfaced **9 actionable findings** — 2 Critical, 3 High, 4 Medium — plus 3 informational items. Every Critical/High/Medium finding has been remediated in code, the server boots clean, and the changed files type-check without errors.

The two most serious issues were both **authorization bypasses affecting the entire local email/password user base**: a horizontal IDOR on subscription cancellation, and KYC daily-limit + CBN reactivation caps that were silently *not enforced* for any local-auth user. Both are now closed.

| Severity | Count | Status |
|----------|-------|--------|
| Critical | 2 | ✅ Fixed |
| High | 3 | ✅ Fixed |
| Medium | 4 | ✅ Fixed |
| Low / Info | 3 | Documented (see recommendations) |

---

## Critical

### C1 — Horizontal IDOR: cancel any user's subscription
- **Where:** `DELETE /api/subscriptions/:id`
- **Issue:** The route deleted/cancelled by subscription `id` with no ownership check. Any authenticated user could cancel **another user's** subscription by guessing/iterating IDs.
- **Impact:** Unauthorized disruption of other users' recurring payments.
- **Fix:** Route now resolves the caller's wallet (`getUserId` → `storage.getWallet`) and `storage.cancelSubscription(id, walletId)` scopes the update by **both** `id` AND `walletId`, returning a boolean. The route returns `404` if the subscription is not owned by the caller.

### C2 — KYC limits & CBN reactivation cap bypassed for all local-auth users
- **Where:** `enforceKycLimits` (`server/kyc.ts`), applied to outflow routes.
- **Issue:** The middleware derived the user id **only** from `req.user.claims.sub` / `req.user.id` (the Replit-OIDC shape). Local email/password users carry their id on `req.localUser.id`, so for **every local-auth user** the middleware found no id and skipped enforcement entirely. This silently disabled the **daily outflow limit** *and* the new **CBN 24-hour post-reactivation cap** for the whole local user base.
- **Impact:** Unlimited outflow regardless of KYC tier; the regulatory reactivation throttle was a no-op for local users.
- **Fix:** `enforceKycLimits` now reads `req.localUser?.id` first (matching `isAuthenticated`/`getUserId`), and reads the amount from `req.body.amount ?? req.body.amountNgn` so card-funding flows are also covered.

---

## High

### H1 — KYC enforcement failed *open* on error
- **Where:** `enforceKycLimits` catch block (`server/kyc.ts`)
- **Issue:** Any internal error (DB hiccup, etc.) fell through to `next()`, allowing the transaction to proceed **without** limit checks.
- **Impact:** A transient failure became an enforcement bypass — the wrong default for a financial control.
- **Fix:** Now **fails closed** with `503` when limits cannot be evaluated.

### H2 — Non-atomic / double refund
- **Where:** `POST /api/admin/transactions/:txId/refund`
- **Issue:** Refund read the transaction, then credited the wallet in a **separate** step. Concurrent requests or repeated clicks could double-credit, and a failure after the status flip could mark a transaction refunded while no money moved.
- **Impact:** Double payout (loss) or stranded refund (user not paid).
- **Fix:** New `storage.refundTransaction(txId)` performs the **entire** operation in one `db.transaction`: `SELECT … FOR UPDATE` on the original row, idempotency check (returns `null` if already refunded), mark-refunded, lock + credit destination wallet, insert the refund record — all atomic. Repeats return `409`.

### H3 — Device reactivation OTP brute-force
- **Where:** `completeReactivation` (`server/device-auth.ts`)
- **Issue:** Under the device-takeover model, a password holder could submit unlimited guesses against the 6-digit email OTP within its 10-minute window — ~10⁶ space is brute-forceable without a limiter.
- **Impact:** Account/device takeover via OTP guessing.
- **Fix:** Added a `reactivation_otp_attempts` counter. The OTP is **burned after 5 wrong guesses** (forcing a fresh login to re-issue), and reset on issue, success, and expiry. The whole verify-and-rebind now runs in one transaction with `SELECT … FOR UPDATE` so concurrent guesses cannot race the counter.

---

## Medium

### M1 — Vault withdrawal race / non-atomic payout
- **Where:** `storage.withdrawFromVault` + `POST /api/vault/:id/withdraw`
- **Issue:** Select-then-update let two concurrent withdrawals both pass the `isBroken` check (double payout), and the vault was marked broken in a different step from the wallet credit (broken vault, no payout on partial failure).
- **Fix:** `withdrawFromVault(vaultId, userId)` now does it all in one transaction: a conditional claim `UPDATE … WHERE id AND userId AND isBroken=false RETURNING` (ownership-scoped, succeeds at most once), then wallet lock + credit, withdrawal transaction insert, and penalty-revenue insert. A downstream failure rolls the claim back.

### M2 — Support ticket ownership spoofing
- **Where:** `POST /api/support`
- **Issue:** The handler trusted `req.body.userId` for ticket ownership, lettings a caller attribute a ticket to another user.
- **Fix:** `userId` is now taken only from the authenticated session/claims; the body field is ignored.

### M3 — Password-reset tokens stored in plaintext
- **Where:** `server/localAuth.ts`
- **Issue:** Reset tokens were persisted in clear text; a DB read (backup leak, SQLi elsewhere, insider) would yield usable reset links.
- **Fix:** Tokens are now **SHA-256 hashed at rest**; the raw token is emailed and lookups are by hash. (SHA-256 is appropriate here — the token is high-entropy random, not a low-entropy password.)

### M4 — Broken RBAC: finance/support admin roles never functioned
- **Where:** `storage.getUserById` + RBAC middlewares (`server/routes.ts`)
- **Issue:** `getUserById` selected only `{isAdmin, isSuperAdmin, email}`, but the finance/support-admin gates read `.isFinanceAdmin` / `.isSupportAdmin` — always `undefined` at runtime. The role system effectively granted **nothing beyond super-admin**, and the admin-invite flow read `.firstName`/`.lastName` (also always blank). Fail-closed, so not directly exploitable, but it defeats least-privilege role separation.
- **Fix:** `getUserById` now returns the full user row, so finance/support gates work as designed. This also cleared the related type errors.

---

## Low / Informational (documented, not blocking)

- **L1 — Monnify webhook IP allowlist is open in sandbox/dev.** This is by design (the dev box has no fixed egress IP). The webhook is still protected by **HMAC signature verification + idempotency**. *Recommendation:* confirm the IP allowlist is enforced in production and `MONNIFY_BASE_URL=https://api.monnify.com` is set.
- **L2 — Bootstrap super-admin auto-grant by env var.** `/api/auth/user` re-applies super-admin to the configured bootstrap admin id on each call (needed because the OIDC user is created after boot). By design. *Recommendation:* ensure the env var is locked in production and rotated if the founder account changes.
- **L3 — Pre-existing type error in an integration module** (`server/replit_integrations/image/routes.ts`: `'ai' is possibly null`). Out of scope for this audit and harmless at runtime (dev uses `tsx`, no type-check), but worth a null-guard for cleanliness.

---

## Controls verified as already sound (no change needed)

- **Wallet debit/credit** are atomic — `db.transaction` + `SELECT … FOR UPDATE` prevents double-spend.
- **Monnify webhook**: HMAC signature verification **and** idempotency keys.
- **Passwords**: bcrypt (12 rounds), account lockout, rate limiters on auth/OTP.
- **Sessions**: hardened cookies; sessions destroyed on device takeover.
- **PII / KYC encryption**: present, with **fail-fast** (`process.exit`) in production if the key is missing.
- **SQL injection**: Drizzle parameterized queries throughout.
- **Headers**: CSP + standard security headers; admin 2FA + inactivity timeout.

---

## Device-Takeover (CBN) Model — confirmed behavior

A new phone takes over an account **only after email-OTP verification** (now brute-force-limited — see H3). On success the **old device is instantly logged out** (all its sessions destroyed) and a **24-hour reduced-outflow cap** is applied (now actually enforced for local users — see C2). This is a controlled takeover, **not** a hard block of the new device.

---

## Recommendations / Next Steps

1. **Add regression tests** for the three concurrency guarantees: concurrent refund, concurrent vault withdrawal, concurrent OTP submission.
2. **Production env checklist:** `MONNIFY_BASE_URL` set to production, Monnify IP allowlist enforced, bootstrap-admin env var locked.
3. **Add a null-guard** for the integration-module type error (L3).

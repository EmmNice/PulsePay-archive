---
name: CBN Device Binding
description: One-Account-One-Device CBN anti-fraud enforcement — schema, login flow, reactivation MFA, 24h limit, admin override.
---

## The Rule
A user account can only be active on ONE device at a time. Login from a different device is blocked unless admin clears the binding.

**Why:** Central Bank of Nigeria anti-fraud mandate for mobile banking.

## Schema (users table — ensureNewColumns)
- `bound_device_id TEXT` — fingerprint UUID stored in localStorage as `pulsepay_device_id`
- `account_state VARCHAR DEFAULT 'ACTIVE'` — ACTIVE | PENDING_REACTIVATION
- `reactivation_limit_until TIMESTAMPTZ` — when CBN 24h ₦20k cap expires (no cron needed, timestamp check is enough)
- `reactivation_otp TEXT` — bcrypt-hashed 6-digit OTP
- `reactivation_otp_expires_at TIMESTAMPTZ` — 10-minute expiry

## Login Flow (server/localAuth.ts)
1. Extract `deviceId` from `req.body.deviceId`
2. If `user.boundDeviceId` is set AND `deviceId` differs → 403 `{ code: "DEVICE_CONFLICT" }`
3. If `user.accountState === "PENDING_REACTIVATION"` → send email OTP → 202 `{ code: "REQUIRES_REACTIVATION", userId, maskedEmail }`
4. On success → `bindDeviceAndKillOtherSessions()` in `req.session.save` callback

## Reactivation (POST /api/auth/reactivate)
- Body: `{ userId, otp, deviceId }`
- Verifies OTP (bcrypt), binds new device, sets `reactivationLimitUntil = NOW() + 24h`
- Creates session, returns user

## 24h Limit (server/kyc.ts — enforceKycLimits)
- Checks `userRow.reactivationLimitUntil > new Date()` BEFORE KYC tier check
- If active: per-transaction cap ₦20,000 + daily cap ₦20,000
- After 24h: timestamp expires naturally, KYC tier limits restore automatically

## Admin Override (server/routes.ts + server/device-auth.ts)
- `POST /api/admin/users/:userId/clear-device` — isAdminMiddleware (support admins can do this)
- Sets `boundDeviceId = null`, `accountState = PENDING_REACTIVATION`
- Kills ALL sessions for user (sessions table + active_sessions)
- Logs security event + audit trail

## Frontend (client/src/pages/Login.tsx)
- Device ID: `localStorage.getItem("pulsepay_device_id")` or create with `crypto.randomUUID()`
- Passed in every login POST body as `deviceId`
- `DEVICE_CONFLICT` → shows a separate screen (not a toast)
- `REQUIRES_REACTIVATION` (202 in onSuccess, data.code check) → shows OTP entry screen
- Back buttons on both screens

## Admin UI (client/src/pages/Admin.tsx)
- `clearDeviceMutation` → POST /api/admin/users/:userId/clear-device
- "Device Binding (CBN)" section shows when `boundDeviceId` OR `accountState === PENDING_REACTIVATION`
- Shows active 24h limit expiry timestamp if `reactivationLimitUntil` is in the future

## How to Apply
- Only for local auth (email/password); Replit OIDC users not affected
- No cron job needed — `reactivationLimitUntil` timestamp is self-expiring
- 202 from login must be checked in `onSuccess` (not `onError`) — it's a 2xx, TanStack Query won't throw

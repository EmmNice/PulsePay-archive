---
name: Schema type gaps
description: Known mismatches between code expectations and actual Drizzle schema columns — using non-existent columns causes TS errors and runtime failures.
---

## transactions table (shared/schema.ts)
- Has: `id`, `fromWalletId`, `toWalletId`, `amount`, `type`, `status`, `note`, `transferNote`, `assignedAdminId`, `createdAt`
- Does NOT have: `userId`, `providerRef`
- To filter by user: join through `wallets` table (`WHERE from_wallet_id = ${walletId} OR to_wallet_id = ${walletId}`)

## users table (shared/models/auth.ts)
- Has: `isAdmin`, `isSuperAdmin`, `isFinanceAdmin`, `isSupportAdmin`, `isCardAdmin`
- Does NOT have: `adminRole` (use boolean flags), `isActive` (no such column)

## cardTransactions table
- `cardId` column is `text` (stores the Allawee card ID string)
- `virtualCards.id` is `serial` (integer, the DB primary key)
- To query card transactions for a given route param (integer cardId): first look up `virtualCards` to get `.cardId` (the Allawee string), then use that string in `eq(cardTransactions.cardId, card.allaweeCardId)`

## virtualCards table
- Has `lastMaintenanceDate: timestamp` in schema, but `storage.createVirtualCard()` insert type may not expose it
- Workaround: cast the insert object `as any` to include `lastMaintenanceDate`

## SecurityEventType (server/securityTelemetry.ts)
- The type union must include every string literal passed to `logSecurityEvent()`
- Known missing values that were added: `signup_otp_sent`, `signup_verified`, `login_unverified`, `admin_lock_unlocked`, `kyc_bypass_attempt`, `card_pin_set`, `card_controls_updated`, `card_token_revoked`, `admin_card_view`, `pin_set`, `pin_reset_otp_sent`, `pin_reset`
- Any new event type added in routes.ts/localAuth.ts must also be added to the union AND the `SEVERITY_MAP` record

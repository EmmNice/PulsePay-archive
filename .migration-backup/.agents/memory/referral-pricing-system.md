---
name: Referral + Dynamic Pricing/Fee System
description: Architecture, atomicity rules, and key decisions for the referral and tier-based transfer fee system
---

## Key Tables
- `users`: added `referral_code` (VARCHAR unique), `referred_by` (VARCHAR), `free_transfer_tokens` (INT default 0)
- `admin_pricing_tiers`: id, label, min_amount, max_amount (null=unlimited), standard_fee, token_fee, is_active, sort_order
- `referrals`: id, referrer_id, referee_id, status (pending|completed), completed_at, tokens_awarded

## Referral Code Format
`PP` + 6 uppercase alphanumeric chars (no 0/1/I/O). Generated via `generateUniqueReferralCode()` in `server/referral.ts`.
Backfilled for existing users on startup in `backfillReferralCodes()` in `server/index.ts`.

## Fee Engine
`server/pricing.ts`:
- `previewTransferFee(userId, amount)` — preview without consuming token (used by GET /api/pricing/fee-preview)
- `applyTransferFee(userId, amount, tx)` — MUST be called inside caller's `db.transaction()`; atomically decrements token via conditional UPDATE (`WHERE freeTransferTokens > 0`)
- Token decrement rolls back automatically if the outer wallet debit fails

## Milestone Logic
`server/referral.ts` — `checkAndProcessMilestone(refereeId)`:
1. Find pending referral row
2. Check bvnVerified = true
3. Check ≥1 wallet credit of ≥₦1,000 (joins via wallets table, not userId on transactions)
4. In one db.transaction: SELECT FOR UPDATE the referral row (prevents concurrent double-award), SELECT FOR UPDATE both budget cap rows, award tokens, increment counter, mark referral completed

**Why FOR UPDATE:** Two concurrent triggers (BVN verify + Monnify funding happen near-simultaneously) must not both award tokens.

## Budget Cap
Stored in `bank_controls`: key=`referral_reward_budget_cap` (default 10000), key=`referral_tokens_awarded` (running total).
Both rows are locked with `FOR UPDATE` inside the milestone transaction before math is computed.

## API Endpoints
- GET `/api/pricing/tiers` — public (for fee calculator)
- GET `/api/pricing/fee-preview?amount=` — authenticated (preview only, no token consumed)
- GET/POST/PATCH/DELETE `/api/admin/pricing-tiers` — GET is isAdminMiddleware, write ops are isSuperAdminMiddleware
- GET `/api/admin/referrals` — isAdminMiddleware (read-only)
- PATCH `/api/admin/users/:id/adjust-tokens` — isSuperAdminMiddleware
- GET `/api/user/referral` — authenticated user's code + stats

## Milestone Triggers
- After BVN verify: `checkAndProcessMilestone(userId).catch(() => {})` (non-blocking)
- After Monnify webhook credit: `checkAndProcessMilestone(va.userId).catch(() => {})` (non-blocking)

## Default Pricing Tiers (seeded on first run)
| Label | Amount Range | Standard Fee | Token Fee |
|-------|-------------|-------------|-----------|
| Nano Transfer | ₦0–₦5,000 | ₦25 | ₦10 |
| Standard | ₦5,001–₦50,000 | ₦50 | ₦25 |
| High Value | ₦50,001–₦200,000 | ₦100 | ₦50 |
| Premium | ₦200,001+ | ₦200 | ₦100 |

## Token Reward
- 3 tokens per completed referral (TOKEN_REWARD constant in referral.ts)
- Referrer earns, not referee
- Cannot self-refer (referrer.id === refereeId check at signup)

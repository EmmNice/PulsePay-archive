---
name: KYC tier limits
description: Daily outflow limits enforced per KYC tier in the external transfer route
---

TIER_DAILY_LIMITS: { 0: 0, 1: 100_000, 2: 500_000, 3: 2_000_000 } (₦/day)
TIER_BALANCE_LIMITS: { 0: 50_000, 1: 150_000, 2: 800_000, 3: 2_000_000 } (₦ max balance)

Only daily outflow is currently enforced (in /api/transfers/external).
Balance cap is defined but not yet enforced in creditWallet (would need userId lookup inside storage).

**Why:** CBN/NIBSS KYC framework requires transaction limits tied to identity verification tier.
**How to apply:** Any new high-value operation should check getDailySpending() before proceeding.

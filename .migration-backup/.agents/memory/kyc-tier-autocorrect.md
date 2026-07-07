---
name: KYC tier auto-correct + dynamic sheet labels
description: Keep displayed KYC tier in sync with completed verifications
---

# KYC tier display

Tier source of truth: `server/kyc.ts` KYC_TIERS. Tier is written on verification (BVN→1, NIN→2,
admin address review→3). `/api/kyc/status` auto-corrected 0→1 and 1→2 but `/api/auth/user` did not,
so the profile bottom sheet (fed by `useAuth`) could show a stale tier.

**Fix:** `/api/auth/user` now upgrades `kycTier` from `bvnVerified`/`ninVerified` before returning.

**Also:** the profile sheet in `client/src/components/Layout.tsx` previously HARDCODED the badge to
"Tier 1 — Verified" and a fixed KYC subtitle. Tier labels/hints must be DYNAMIC per `kycTier`
(0 Unverified, 1 BVN, 2 Full KYC, 3 Premium) — mirror Profile.tsx TIER_CONFIG. Never hardcode.

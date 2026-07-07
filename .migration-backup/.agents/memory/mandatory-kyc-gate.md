---
name: Mandatory KYC gate (block spending until BVN/Tier 1)
description: How the non-bypassable "no money out until BVN verified" rule is enforced across all wallet-outflow paths
---

# Mandatory KYC gate

**Rule:** No money may leave a wallet until the user is verified — `kycTier >= 1 || bvnVerified === true`.
Inbound funding/deposits stay allowed (users can fund, just not spend).

**Why:** Product decision (2026-07) — new users must complete BVN (Tier 1) before any spend.

**How to apply — every wallet-OUTFLOW path must be gated, not just obvious routes:**
- `enforceKycLimits` (server/kyc.ts) inlines the gate BEFORE amount parsing, and already covers
  airtime/data/electricity/cable/internal transfer/external transfer/card fund/wallet fund-card init.
- `requireKycVerified` (server/kyc.ts) is the gate WITHOUT daily-limit counting — use it on outflow
  routes that shouldn't count against the transfer daily limit (vault deposit, subscription create).
- **Non-route debits count too:** the card-maintenance cron must check owner verification before
  `debitWallet`. Any new cron/system debit path needs the same check.
- Predicate must accept `bvnVerified` even if `kycTier` backfill is momentarily stale, or you wrongly
  block verified users (bit external transfer's in-handler check once).
- Both middlewares fail CLOSED (503) if the check can't run.

**Client:** /api/auth/user exposes kycTier+bvnVerified; Dashboard shows an amber "Verify your identity"
banner → /kyc when unverified; blocked actions surface the server's `KYC_REQUIRED` message via toast.

**Vault create** (POST /api/vault/create) is intentionally NOT gated — it only creates the record;
the debit happens in /api/vault/:id/deposit, which IS gated.

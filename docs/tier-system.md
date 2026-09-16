# The customer tier system

One tier system, four first-class tiers, and PulsePay owns it.

    TIER_0  ·  TIER_1  ·  TIER_2  ·  TIER_3  ·  TIER_3_PREMIUM

`TIER_3_PREMIUM` is a tier. Not a plan, not a subscription, not an add-on, and not a grant layered
on top of another tier. It sits in the same ordered set as the others, is stored in the same column,
and is understood by the same enforcement code.

## Why this replaces the grant model

Premium was previously a per-customer GRANT: three columns on `users`
(`premium_vip_daily_ngn`, `premium_vip_per_txn_ngn`, `premium_vip_balance_uncapped`) that
`applyPremiumVip` layered over Tier 3's limits, gated on `tier === 3`.

That model produced a defect within a day of a tier being changed. A customer reconciled from Tier 3
to Tier 2 kept the grant row, so one part of the system said "Ultimate, ₦5,000,000" and another
enforced Tier 2 — because "does this customer have Premium" had two answers. Fixed in #640 by making
the screen ask the money path's question, and the underlying shape was still two concepts for one
fact.

A tier cannot disagree with itself.

## Two facts, and only one of them is the tier

| | `users.kyc_tier` | `users.effective_tier` |
|---|---|---|
| Means | what the PROVIDER verified | what PulsePay currently allows |
| Range | 0–3 | the five tier codes |
| Written by | 9PSB outcomes: the upgrade webhook, the reconciler, the tier-1/2/3 KYC routes | founder/admin, and the internal review flow |
| Read by | 9PSB payloads, KYC workflow gates, provider comparisons | **every limit and permission decision** |
| Premium | never | `TIER_3_PREMIUM` |

`effective_tier` is nullable, and NULL means "follow the provider tier". That is what makes this an
extension rather than a migration: every account that has never had an internal change behaves
exactly as before, and no backfill has to be right for the system to be correct.

This is one tier system with a provider input, not two systems. The effective tier IS the tier —
`limitsFor` takes it and nothing else. `kyc_tier` is demoted to an input to it, in the same way
`identity_status` and `bvn_verified` are inputs.

### Why not simply widen `kyc_tier` to a fourth value

Two reasons, both discovered in the code rather than assumed.

**It is sent to 9PSB.** `kyc_tier` feeds provider payloads and provider comparisons
(`compareTiers`, `wallet_upgrade`). A value 9PSB has no concept of does not belong in a field they
are shown.

**A read path would undo the admin.** `GET /api/auth/user` (`routes.ts:1736`) and
`GET /api/kyc/status` (`routes.ts:8293`) recompute `derivedKycTier` and **write the correction back**.
An admin downgrade to Tier 1 on a customer whose NIN is verified would be silently restored to Tier 2
by the customer's next page load. Keeping the internal tier in its own column means the auto-correct
keeps doing its job — correcting the PROVIDER tier — and cannot fight an operator.

## What each tier allows

Outgoing limits are enforced as both a per-transaction and a rolling-24h ceiling. `balanceCap` is a
credit-side ceiling checked on every inbound path.

| Tier | Label | Per transaction | Daily out | Balance cap |
|---|---|---|---|---|
| TIER_0 | Basic | ₦3,000 | ₦3,000 | ₦20,000 |
| TIER_1 | Standard | ₦50,000 | ₦50,000 | ₦300,000 |
| TIER_2 | Pro | ₦100,000 | ₦200,000 | ₦500,000 |
| TIER_3 | Premium | ₦2,000,000 | ₦2,000,000 | ₦5,000,000 |
| TIER_3_PREMIUM | Ultimate | ₦5,000,000 | **₦5,000,000** | no cap |

`TIER_3_PREMIUM` sits exactly at `REGULATORY_TIER_CEILINGS[3]`, the licensed maximum for a fully
verified individual. The clamp against that ceiling stays, so no stored or configured value can put
an unlicensed limit on the money path.

The label is "Ultimate" and the tier is "Tier 3 Premium". Tier 3 is already called "Premium" to
customers, so a second thing called Premium in the same list would be unreadable — the code is
`TIER_3_PREMIUM` as the brief names it, and the customer-facing word stays `ACCOUNT_UPGRADE_LABEL`.

## Changing a customer's tier

Founder/admin sets `effective_tier` directly. It takes effect on the next money movement, which is
immediate in the only sense that matters: the binding check re-reads the tier inside the debit
transaction, under the wallet's advisory lock. There is no cache to invalidate and no session to
refresh.

    TIER_3 → TIER_2           Tier 2 ceilings apply to the next transfer
    TIER_2 → TIER_3           Tier 3 ceilings restored, no provider call
    TIER_3 → TIER_3_PREMIUM   ₦5,000,000 daily applies
    TIER_3_PREMIUM → TIER_3   back to ₦2,000,000

### No provider call, ever, for an internal change

9PSB owns provider-side verification. It is not the authority for what PulsePay allows afterwards.

An internal tier change must therefore trigger no outbound provider request. Three specific things
make that true, and each is a trap that was found in the code rather than reasoned about:

1. **It does not touch `kyc_tier`.** The upgrade reconciler selects candidates on
   `provider_upgrade_requested_tier = '3' AND kyc_tier < 3` (`kycUpgradeReconciler.ts:270`). Lowering
   `kyc_tier` on an account that once requested Tier 3 would make it poll 9PSB on every pass, for
   ever. Because internal changes leave `kyc_tier` alone, that state cannot be created by one.
2. **It does not enqueue a card KYC sync.** The existing admin override calls
   `enqueueAllApprovedTiers` (`routes.ts:4782`), which queues a row the worker later sends to the
   card issuer. An internal tier change is not new verified information, so it queues nothing.
3. **It does not go near `upgradeWalletTier`.** The only outbound tier request is
   `POST /api/v1/wallet_upgrade`, reached from the Tier 2 NIN route and the Tier 3 address upload.
   Neither is on this path.

Asserted by tests that fail if a provider client is called at all during a tier change.

## Downgrade to Tier 2, and getting back up

When an admin downgrades a customer from Tier 3 to Tier 2, the route back is an **internal** review,
not a second 9PSB verification. The customer submits a document; PulsePay reviews it; an admin
restores the tier.

This is deliberately not the 9PSB Tier 2 flow. It calls no provider API and waits for no webhook —
9PSB already verified this customer, and asking them to verify the same person again to undo an
internal decision would be both wrong and slow.

### Documents are configurable, not hardcoded

The customer may be asked for whatever the reviewer needs: passport, driver's licence, national ID,
voter's card, utility bill, bank statement, or something added later without a deploy. So the
accepted document types are data, not a union type in the source, and a submission records which
type was supplied. One request may carry several documents.

Shape, extending the `limit_upgrade_requests` pattern that already does "customer submits evidence →
admin decides → tier changes":

    tier_review_requests      one open request per customer, a target tier, a status
    tier_review_documents     one row per uploaded document: type, storage key, mime, size
    tier_document_types       the configurable catalogue: code, label, whether it needs a number
                              or an expiry, and whether it is currently offered

Storage-first ordering, as the Tier 3 upload already does: bytes land in object storage before any
row claims they exist. Access is via the existing short-lived signed document token, bound to the
specific document key so a token for one file cannot stream another.

## Audit

Every tier change and every document decision is recorded, because "who allowed this customer to
send ₦5,000,000, and on what evidence" is a question that will be asked.

    tier_change_history   from, to, actor, reason, source (ADMIN | PROVIDER | REVIEW | SYSTEM),
                          and the provider tier at the time, so an internal change can always be
                          told apart from a provider one

There is no such table today: tier changes are visible only through `admin_audit_logs` and
`compliance_audit_logs`, neither of which is queryable as a customer's tier history.

## Enforcement

Receiving money continues to follow the customer's current status, including the tier's balance cap.
Outgoing money is checked against the effective tier **immediately before execution**, server-side,
on every path.

The binding check is `assertSpendWithinLimits`, which runs inside the debit transaction under
`pg_advisory_xact_lock` on the wallet. `enforceKycLimits` stays as the pre-flight that gives a useful
error before work is done, and remains explicitly non-binding.

Known pre-existing gaps, named in `routes.ts:764` and unchanged by this work, listed here so they are
not mistaken for coverage: `POST /api/cards/create` (debits an issuance fee),
`POST /api/vault/:id/withdraw`, and several fee-bearing card paths carry no tier ceiling check. They
need the binding check too; that is separate work and is tracked rather than assumed.

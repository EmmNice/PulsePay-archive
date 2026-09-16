# Phase 2 — making the journal the authority for spending

**Status: PLAN. Nothing in this document is implemented.** It exists to be argued with before any
code changes the balance authority on a system holding real customer money.

## The inversion

Today:

```
wallets.balance  →  spend authorization  →  journal mirror (posted from the transactions row)
```

Target:

```
immutable journal  →  authoritative position  →  spend authorization
                                              →  wallets.balance as a derived projection
```

The distinction that matters: `wallets.balance` does not disappear. It stops being *consulted* to
decide whether money may move, and becomes a read model maintained from the journal. Nothing in
this plan reverts to it as the authority to make a stage easier — the compatibility period below
keeps it *maintained*, not *authoritative*, and the difference is enforced rather than intended.

## Why this is not a rename

The current authorization is one statement, repeated:

```sql
UPDATE wallets SET balance = balance - :amt
 WHERE id = :id AND balance >= :amt
```

Authorization and mutation are the same statement, which is exactly why it is race-safe: the
predicate is evaluated under the row lock the UPDATE takes. Any replacement has to preserve that
property. A journal-derived balance that is read, checked in application code, and then written is
strictly worse than what exists today — it reintroduces the read-then-write race the current design
already avoids.

So the target authorization is also a single statement whose predicate is evaluated under a lock:
an insert into the journal that a database constraint refuses if it would drive the customer's
position below zero. The authorization becomes the constraint, not a check the application performs.

## Inventory: every path that moves a customer balance

21 sites. All are drizzle `update(wallets)`; there is no raw `UPDATE wallets` anywhere in `src/`.
Verified 2026-09-15 by enumeration, and every one of the 21 writes a `transactions` row inside the
same database transaction as the balance change — which is the property the whole migration rests
on.

### Debits — 13

| # | Site | What it is | Guarded |
|---|---|---|---|
| 1 | `storage.ts:576` `debitWallet` | the shared primitive | `balance >=` + `amt > 0` |
| 2 | `routes.ts:12062` | internal transfer, sender | `balance >=` |
| 3 | `routes.ts:12632` | external transfer, `amount + fee` as one figure | `balance >=` |
| 4 | `routes.ts:16935` | vault deposit | `balance >=` |
| 5 | `routes.ts:8944` | NIN/KYC lookup fee | `balance >=` |
| 6 | `routes.ts:14088` | card issuance fee | `balance >=` |
| 7 | `routes.ts:19469` | card maintenance fee | `balance >=` |
| 8 | `subscriptions/engine.ts:471` | subscription charge | `balance >=` |
| 9 | `vault/autoFund.ts:300` | scheduled vault funding | `balance >=` + `FOR UPDATE` |
| 10 | `vault/settle.ts:195` | vault break penalty | `balance >=` (added in #628) |
| 11 | `cards/failures.ts:437` | card failed-transaction fee | `balance >=` |
| 12 | `cards/feeRecovery.ts:189` | card fee recovery | `balance >=` |
| 13 | `cards/obligations.ts:346` | card obligation settlement | `balance >=` |

**All 13 carry the predicate.** That is worth stating explicitly because an earlier draft of this
plan claimed `vault/autoFund.ts` did not, on the strength of a grep whose window was too narrow to
see a predicate written as `and(eq(...), sql\`... >= ...\`)` rather than inline. It has both the
predicate and a `SELECT ... FOR UPDATE` above it. Three sites take the explicit row lock as well —
`routes.ts:16934`, `routes.ts:8943` and `vault/autoFund.ts:299` — which is belt-and-braces rather
than necessary, since the predicate is already evaluated under the UPDATE's own lock.

The migration therefore does not inherit a known-unguarded path. What it inherits is 13 paths whose
guard is *correct but replicated*, which is the actual problem: the protection is a property of 13
statements rather than of the schema, and #628 exists because that property was one careless amount
away from failing.

### Credits — 8

| # | Site | What it is |
|---|---|---|
| 1 | `storage.ts:657` `creditWallet` | the shared primitive |
| 2 | `storage.ts:1775` `approveTransferRefund` | admin-approved transfer refund |
| 3 | `storage.ts:2723` `refundTransaction` | bill/VAS refund |
| 4 | `routes.ts:12079` | internal transfer, recipient |
| 5 | `vault/settle.ts:154` | vault maturity, gross |
| 6 | `vault/sweep.ts:181` | vault sweep payout |
| 7 | `cards/reversal.ts:85` | card reversal |
| 8 | `cards/ledgerReversal.ts:448` | card ledger reversal, admin-approved |

Credits need the same treatment as debits and are the half most likely to be skipped, because a
credit cannot overdraw and therefore feels safe. It is not: a credit that reaches `wallets.balance`
and not the journal is precisely the ₦5,000 continuity break, in the direction that creates money.

## Stages

Each stage is independently shippable, independently valuable, and independently reversible. No
stage begins until the previous one has held for its stated window.

### Stage 1 — a balance cannot change without a journal entry

Database-enforced, not convention-enforced. Today the poster is an `AFTER INSERT` trigger on
`transactions`, and the guarantee "every balance change writes a `transactions` row" is a property
of 21 call sites — true today, verified by enumeration, and one new call site away from false.

Mechanism: a constraint that fires at COMMIT and refuses any transaction that changed
`wallets.balance` without producing a corresponding `ledger_entries` row for that wallet. A
`DEFERRABLE INITIALLY DEFERRED` constraint trigger on `wallets` can do this — it sees the balance
delta, and at commit time it can require a matching journal entry.

Why this is the right first stage: it converts the migration's central assumption from *audited* to
*enforced*, and it is valuable even if Phase 2 never proceeds. It also makes the remaining stages
mechanical rather than risky, because after this the journal cannot be behind.

Exit criterion: the constraint is live, every existing suite passes, and a deliberate attempt to
move a balance without a journal entry fails in a test.

### Stage 2 — shadow authorization

**Revised after stage 1 shipped, and deliberately smaller than first drafted.**

The original plan was: compute the journal's authorization decision alongside the existing one on
every debit, record both, and alarm on a disagreement.

That machinery is not being built, because stage 1 already subsumes it. Stage 1 enforces, at every
COMMIT that moves a balance, that the journal's derived position **equals** the stored balance. Given
that equality, "would the journal have refused this spend?" and "did `wallets.balance` refuse this
spend?" are the same question with the same inputs — a parallel decision log would restate a
guarantee the constraint already provides, and its agreement rate would be 100% by construction
rather than by evidence.

What stage 2 actually consists of, then:

1. **The balance calculation itself**, which is the middle box of the target state and is now built:
   `ledger_wallet_balance_minor` (the O(1) maintained position, what stage 3 authorises against) and
   `ledger_wallet_balance_recomputed_minor` (ground truth, rebuilt from the immutable entries, never
   on a money path). Two functions rather than one because a maintained number that has drifted from
   the entries would have an authorization reading fiction, and it must be possible to say so per
   wallet. Neither is called by any money path yet, and there is a test asserting that.

2. **The observation window**, unchanged: stage 1 running in REPORT mode against real traffic with
   zero `BALANCE_WITHOUT_JOURNAL` findings. 14 days and at least one debit through each of the 13
   paths, whichever is later, with untraversed paths reported NOT PROVEN rather than assumed.

   **Window status, 2026-09-16.** Opened 2026-09-15 10:03 UTC. Elapsed: ~28 hours of the 14 days.
   Findings: **zero**, and no wallet's stored balance disagrees with its journal.

   Traffic observed so far — 17 movements, 9 as debits and 8 as credits:

   | exercised under the constraint | NOT PROVEN |
   |---|---|
   | electricity, data, airtime, bill_refund, reversal, card_funding, card_withdrawal | bank_transfer, cable, subscription, credit, transfer_in, transfer_out, card_issuance_fee, card_issuance_refund, card_maintenance_fee, vault_deposit, vault_withdrawal, vault_break_penalty |

   The right-hand column is the reason the window is not over, and it is listed rather than assumed
   because that is what this criterion demands. The vault types matter most: `vault/settle.ts` credits
   and debits the same wallet in one transaction, which is the shape stage 1's final-state check exists
   to tolerate.

   Mode was switched to ENFORCE on 2026-09-16 14:26 UTC and back to REPORT at 14:28, before any
   customer traffic met it. That excursion moved a bar this document fixed in advance, which is the
   thing the wording was written to prevent; it is recorded here rather than quietly reverted. It did
   establish one fact the plan lacked: enforcement demonstrably refuses on the production database and
   not only in tests. See the docblock in `migrate_ledger_authority.ts` for the exact refusal.

Only (2) remains, and it cannot be compressed by writing code — it is elapsed production time.

Exit criterion: **zero disagreements across a defined window** — a minimum count of real debits and
a minimum elapsed period, both stated before the window opens so the bar cannot be moved afterwards.
Concretely: 14 days and at least one debit through each of the 13 paths, whichever is later. Paths
that see no traffic in the window are listed explicitly as NOT PROVEN rather than assumed.

### Stage 3 — the flip

`ledger_account_balances` for customer accounts moves to `allow_negative = false`, which makes the
existing non-negativity trigger binding. The debit paths post to the journal, and the constraint is
what refuses an overspend. `wallets.balance` is maintained as a projection from the journal.

This is one flag, at the database level, and it is per-account rather than global — so it can be
enabled for a cohort before all customers. Order: internal test accounts, then a small cohort, then
all. Each step observed for the sweep's cadence before widening.

Note the direction of travel is the same switch the poster's own comment already anticipates: the
`allow_negative = true` on customer accounts exists precisely because the journal is a mirror today,
and it is documented as "the switch that makes the journal authoritative in phase 2".

### Stage 4 — retire the old authority

Only after stage 3 has held for a stated window. The `balance >= :amt` predicates stop being the
authorization and remain as defence in depth. `wallets.balance` remains as the projection the app
reads for display.

Stage 4 is the point of no return: it is the first stage after which rollback to `wallets.balance`
as the authority is **not** safe, because the projection is no longer guaranteed to have been
maintained independently. That is stated here so the decision is taken deliberately.

## Rollback

| Stage | Rollback | Safe because |
|---|---|---|
| 1 | Drop the constraint trigger | It only refuses; it never writes |
| 2 | Stop computing the shadow decision | Nothing was binding |
| 3 | `allow_negative = true` on customer accounts, authorization reverts to the predicate | `wallets.balance` is still maintained in lockstep, guaranteed by stage 1 |
| 4 | **None.** Forward-fix only | The projection is no longer independently maintained |

Stage 3's rollback is the one that matters, and it is only sound because stage 1 makes divergence
impossible rather than unlikely. It is a break-glass control with an alarm, not a mode to sit in: a
rollback raises a `critical` event and the migration does not resume until the disagreement that
prompted it is explained.

This is deliberately not "make `wallets.balance` authoritative again to simplify the migration". It
is a bounded, alarmed, one-stage reversal that exists because a system holding customer money needs
one, and it expires at stage 4.

## Reconciliation checks that must hold throughout

All of these exist today and run every 30 minutes via `sweepLedgerVerification`:

- trial balance exactly 0
- `ledger_account_balances` agrees with a re-sum of `ledger_entries`
- every wallet's journal-derived balance equals `wallets.balance` — **the check that becomes the
  migration's continuous proof**, since stages 1–3 are precisely the claim that these cannot diverge
- no negative derived customer position
- `liability:internal_clearing` nets to 0
- no unpostable rows other than `awaiting_settlement`

Plus, as a standing measurement rather than a gate: `unbackedAssetPositions`, which quantifies the
gap to real cash and is the subject of the separate 9PSB work.

## Concurrency tests required before stage 3

Against a real multi-connection PostgreSQL, not PGlite. PGlite is a single connection and cannot
express any of these.

1. N parallel debits of the full balance → exactly one succeeds, position exactly 0, never negative.
2. N parallel partial debits summing to more than the balance → exactly the affordable number
   succeed, and the sum of successes equals the opening balance exactly.
3. Boundary under contention: ₦3,000.00 succeeds and ₦3,000.01 is refused, with a concurrent debit
   racing each.
4. A debit and a credit racing on the same position conserve money exactly.
5. Replay: the same idempotency key posted N times in parallel → exactly one posting.
6. Mid-transaction failure rolls the journal back with the money — zero orphan entries.
7. The stage 1 constraint under concurrency: a balance change with a suppressed journal entry fails,
   and fails without blocking unrelated wallets.
8. Stage 3 flip while debits are in flight: no debit is authorized under one regime and recorded
   under the other.

Test 8 is the one with no precedent in the repository and the one most likely to be skipped.

## Proof obligation: no customer balance can change without a journal entry

Stated as a falsifiable claim, because "we checked all the call sites" is what the current design
already rests on and is what this stage exists to replace:

> For every committed transaction that changes `wallets.balance` by δ ≠ 0 for wallet W, there exists
> a `ledger_entries` row in that same transaction whose account is `liability:wallet:W` and whose
> signed amount equals δ.

Proofs, in ascending order of strength:

1. **Enumeration** (what exists today): 21 sites, each verified. Refutable by adding a 22nd.
2. **Constraint** (stage 1): the database refuses the transaction. Refutable only by dropping the
   constraint, which is itself detectable.
3. **Structural** (stage 4): `wallets.balance` is only ever written by the projection, so there is
   no path that could change it without a journal entry, because there is no other writer.

Stage 1 delivers (2). Stage 4 delivers (3). The plan does not claim (3) before then.

## What this plan does not cover

Reconciliation to the real 9PSB cash position. That is separate work with a separate blocker, and
it is not a precondition for the journal becoming authoritative — a journal can be authoritative for
what customers are owed while the backing position is still being built. Both are required before
production-ready; neither requires the other first.

## Open questions for the owner

1. **Stage 2 window.** 14 days and one debit per path is proposed. Paths with no traffic in the
   window will be reported NOT PROVEN — is a longer window preferable to shipping stage 3 with some
   paths unexercised, or should low-traffic paths be exercised deliberately in a staging environment
   and counted?
2. **Stage 3 cohorting.** Per-account enablement is available. Is a cohort rollout wanted, or is a
   single flip after a clean stage 2 preferred?
3. **The external transfer's folded fee.** `routes.ts:12632` debits `amount + fee` as one figure, so
   the journal receives one entry for the gross and the split is recovered at settlement. Under the
   target design the authorization is against the gross, which is correct — but it means the
   customer's position and the beneficiary's payout differ by the fee for the lifetime of the
   transfer. Worth confirming that is the intended reading before it is enforced by a constraint.

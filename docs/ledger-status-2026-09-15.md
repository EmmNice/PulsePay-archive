# Ledger status — 2026-09-15

**Verdict: NOT production-ready.** The ledger is not yet backend-authoritative, and it is not yet
reconcilable to the 9PSB cash position. Both were named as preconditions and neither is met.

What is true is narrower and worth stating precisely: **a customer cannot overspend, and that is now
proven rather than argued** — including under real concurrency, at the boundary, and against every
manipulation route that was tried.

Everything below is separated by evidentiary status, because the distinction between "tested" and
"believed" is what went wrong the first time.

---

## PROVEN

Each of these has a test that runs, and each was checked by mutation where a passing test could
otherwise have been vacuous. Figures are from a real PostgreSQL 15.18 unless noted.

### The hard financial invariant

| Claim | Evidence |
|---|---|
| ₦3,000.00 succeeds, ₦3,000.01 is refused, and nothing is written | adversarial harness, 44/44 |
| 30 parallel full-balance debits on ₦3,000 → **exactly 1** wins, closing ₦0.00 | real multi-connection PG |
| 40 parallel ₦200 debits on ₦3,000 → **exactly 15** win, debits sum to exactly ₦3,000.00 | real multi-connection PG |
| No negative, NaN, Infinity, float-drift, sub-kobo or exponent-notation path around the guard | 25 + 11 cases |
| `0.1 + 0.2` against ₦0.30 lands exactly on ₦0.00 | columns are `numeric`, never float |
| Amount + fee is guarded as a total, so the fee cannot be the thing that overdraws | harness |
| 10 simultaneous identical webhook redeliveries → **exactly 1** credit | real PG |
| A failed ledger insert rolls the debit back entirely; zero orphan rows | harness |

### The journal

| Claim | Evidence |
|---|---|
| Debits equal credits: trial balance exactly 0 under every tested load | 58 + 11 cases |
| An unbalanced *or single-legged* transaction cannot commit | deferred constraint trigger, real PG |
| `ledger_entries` and `ledger_transactions` refuse UPDATE and DELETE | append-only triggers |
| Idempotency: replaying a posting under the same ref writes nothing | `ON CONFLICT (ref) DO NOTHING` |
| Movement is derived from recorded balance snapshots, not `status` | proven against the `refunded` case |
| The journal-derived balance is arithmetically correct — both the O(1) maintained position and the ground-truth rebuild from entries — including after 40 racing spends | 6 cases + real PG |
| A tampered maintained position is detected by rebuilding from the immutable entries | mutation-verified |

### A balance cannot change without a journal entry

| Claim | Evidence |
|---|---|
| In ENFORCE mode the write is **refused** and rolled back | 23 cases |
| In REPORT mode it commits and is recorded — observationally invisible to a money path | 23 cases |
| A transaction updating **one wallet twice** does not trip it | mutation-verified: the naive `NEW.balance` implementation fails exactly this |
| The offending writer is refused while 8 concurrent bystanders commit normally | real PG |
| A missing config row reads as REPORT, so an absent setting can never mean "refuse money" | test |

### Money out and money in

| Claim | Evidence |
|---|---|
| A settled payout relieves `asset:payouts_in_flight` to **exactly zero** | 13 cases |
| A failed payout also returns it to **exactly zero**, by a different route, earning no fee | 13 cases |
| Transfer fees reach `income:fees`; inbound fees reach `income:fees`; both idempotent under replay | 13 + 10 cases |
| Verified inbound settlement lands in `cash:psb:float` holding the **gross**, customer owed the **net** | 10 cases |
| Every float entry is traceable back to the 9PSB provider reference it was verified against | test walks the path |
| The float is never a customer's spendable figure — two customers, one pooled backing position | test |

### Detection

| Claim | Evidence |
|---|---|
| A discrepancy becomes a work item, alarmed once per incident — not once per pass, not once per replica | 16 cases + real PG; mutation-verified |
| A negative platform asset is measured and reported, and cannot be read past in the verdict line | tests |
| `LEDGER OK` cannot be mistaken for "backed by cash" — the verdict always carries the provider status | test |

### Tooling

- All three workflow files are **valid**: `actionlint 1.7.7`, zero findings.
- **All 9 local gates pass in 190s**: lockfile, typecheck, dependency audit, 9,945 api-server tests,
  1,369 web tests, 44/44 adversarial, 11/11 journal concurrency, both Vite production builds, and a
  7.3M Hermes bundle.

---

## DISPROVEN

Claims that were believed — several of them written down in the codebase — and turned out to be
false. All are fixed; they are listed because the fact that they were believed is the useful part.

1. **"`decimalPlacesOf` defers exponent notation to the caller's range checks."** Both callers only
   had a *lower* bound, so nothing handled it. `"1004.999e0"` passed the two-decimal gate and was
   debited as **₦1005.00** — the customer charged more than they submitted, via a form no UI produces.
2. **"The journal can never refuse a money path."** The backfill created customer accounts with
   `allow_negative = false` while the poster used `true`, and `ledger_account_id` returns early for an
   existing code, so whichever ran first won permanently. Reproduced: `check_violation` raised
   **inside a customer's money transaction**. A real payment fails.
3. **"A skipped posting is recoverable."** The poster was `AFTER INSERT` only, so a row inserted
   before its money moved was never revisited when it settled. The money moved; the journal was
   permanently short; nothing recorded that anything was missing.
4. **"The backfill rolls back an unbalanced journal."** The gate was `trialBalanceMinor !== 0`, which
   is identically zero because every write is a balanced pair. The check that would have caught a bad
   backfill was computed, commented as the real failure condition, and never read.
5. **"`asset:payouts_in_flight` means money in flight."** Never relieved on success. It meant "money
   ever sent" and grew without bound.
6. **"`cash:psb:float` is the account customer liabilities are backed by."** It was permanently
   **zero** — inbound posted to an in-transit account awaiting a sweep that does not exist.
7. **"`income:fees` receives fee revenue."** It received card and KYC fees and **not one naira** of
   the two largest streams, transfer and inbound funding.
8. **"CI needs a workflow fix."** The workflows are valid. The block is account-level.
9. **My own claim, in an early draft of the Phase 2 plan: "`vault/autoFund.ts` has no `balance >=`
   predicate."** False — it has the predicate *and* a `FOR UPDATE`. All 13 debits carry the guard. The
   draft was corrected before the plan was committed; recorded here because a plan asserting a
   vulnerability that does not exist would have sent someone to fix nothing.

---

## NOT PROVEN

No evidence either way. Not blocked by anything external — simply not established, and therefore not
to be relied on.

1. **Stage 1 in ENFORCE mode against real production traffic.** Every one of the 13 paths was read
   and every one writes balance snapshots, so no skip *should* be reachable. "Should" is exactly what
   the enumeration said before #628. This is why the constraint ships in REPORT mode.
2. **The 13 debit paths individually, end to end, under the constraint.** The tests use
   representative transaction shapes, not each production call site.
3. **Behaviour at production data volume.** The backfill runs as one transaction inside the boot
   readiness path. Negligible at the ~197 rows production holds; unproven at scale, and it holds row
   locks on hot counter accounts while it runs.
4. **`verifyLedger` cost as the journal grows.** Two of its six checks are full scans of
   `ledger_entries`. Fine now; will need chunking before `transactions` does.
5. **That no live path can produce a snapshot-less, non-completed row alongside a balance change.**
   Read as impossible. Not observed.
6. **The mobile app on a handset.** A Hermes compile is not a run.
7. **Stage 3 rollback in practice.** The mechanism is one flag and is sound by construction given
   stage 1; it has not been rehearsed against a live cohort.

---

## BLOCKED

Cannot proceed without something outside the code.

| # | Blocked | On what | Who |
|---|---|---|---|
| 1 | GitHub Actions executing any gate | Actions billing — 1,893 runs, every one `startup_failure` before a job is scheduled | Owner |
| 2 | **Stage 3 — flipping the balance authority** | The observation window: stage 1 in REPORT mode with zero `BALANCE_WITHOUT_JOURNAL` findings, 14 days and one debit per path. Elapsed production time; cannot be compressed by writing code | Time |
| 3 | **Float ↔ 9PSB reconciliation** | No pooled-float balance endpoint is known to this codebase. `wallet_enquiry` returns a per-NUBAN `availableBalance` and the client is sandbox-verified, but that is not the pooled float | 9PSB / owner |
| 4 | `asset:vas_prepaid` being balance-sheet-true for 9PSB VAS | 9PSB reports neither our balance nor the wholesale cost of a vend. The **VTpass half is closable in code** — it reports both | 9PSB |
| 5 | `cash:swerv:float` | No data source for a Swerv corporate/pooled balance | Swerv |
| 6 | Clearing the historical `cash:in_transit:psb` position | The underlying 9PSB cash movement cannot be evidenced. **Preserved and classified rather than swept**, per instruction — moving it would assert a settlement nobody can prove | Unresolvable |
| 7 | The ₦5,000 continuity break's cause | Explained in nature and quantified exactly by two independent methods. No record of where the money went exists to be found | Unresolvable |

---

## What has to be true before "production-ready"

Both of these, and neither is met:

1. **Backend-authoritative.** Stage 3 complete: the journal's position authorises spending and
   `wallets.balance` is a derived projection. Blocked on #2 above.
2. **Reconcilable to the underlying 9PSB cash position.** Blocked on #3 above.

Stage 1 is the precondition for (1) and it is done and enforced-capable. The chart of accounts and
the posting model for (2) are done; what is missing is the provider-side figure to compare against.

## Next actions, in dependency order

1. **Owner:** clear the Actions billing block. Until then one machine and one person's discipline is
   the only gate, and nothing prevents an unverified push.
2. **Owner:** confirm the stage 2 window parameters, and whether low-traffic debit paths should be
   exercised deliberately in staging and counted, or reported NOT PROVEN.
3. **Owner / 9PSB:** establish whether a pooled-float balance or a periodic statement feed is
   obtainable. This is the single blocker on reconciliation to cash.
4. **Then:** flip stage 1 to ENFORCE, observe, and proceed to stage 3 per the plan.
5. **Independently closable now:** feed `asset:vas_prepaid` for VTpass from `walletBalance()` and the
   recorded wholesale cost.

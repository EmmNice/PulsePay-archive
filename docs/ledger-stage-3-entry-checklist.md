# Stage 3 entry checklist and observation-window evidence

**Status: the window has NOT started.** This document defines what must be true to start it, what must
be collected during it, and what must be presented to the owner afterwards. Stage 1 is in REPORT mode
and nothing in shipped code sets ENFORCE.

The purpose of writing this before the window opens is that the bar cannot then be moved. A criterion
agreed after seeing the data is not a criterion.

---

## The one distinction this document exists to protect

There are two kinds of evidence and they are not interchangeable.

| | Laboratory evidence | Production observation evidence |
|---|---|---|
| What it shows | The mechanisms behave correctly | The 13 money paths behave as expected on real traffic |
| Where it comes from | 10,002 tests, 44/44 adversarial, 13/13 concurrency, six mutation checks | `ledger_authority_violation`, `ledger_verification_incident`, the sweeps, over 14 days |
| Gates Stage 3? | **No** | **Yes** |
| Status today | Complete | Not started |

Everything already proven is the first column. It is a precondition for *starting* the window, not a
substitute for it. No count of passing tests may be presented as window evidence.

---

## Part A — entry criteria. All must hold before the window opens.

### A1. Internal reconciliation work complete

| # | Item | Status |
|---|---|---|
| A1.1 | A balance cannot change without a journal entry, database-enforced | ✅ Stage 1, REPORT mode |
| A1.2 | The journal-derived balance calculation exists and is proven correct | ✅ both fast path and ground-truth rebuild |
| A1.3 | Settled payouts relieve `asset:payouts_in_flight` to exactly zero | ✅ |
| A1.4 | Both fee streams reach `income:fees` | ✅ transfer at settlement, inbound at credit |
| A1.5 | Verified inbound settlement lands in `cash:psb:float` at gross | ✅ |
| A1.6 | VTpass drawdown reconciled against provider-reported cost | ✅ |
| A1.7 | VTpass top-ups recorded with full provenance | ✅ |
| A1.8 | VTpass float reaches `RECONCILED` in production | ⬜ **requires an operator to record the opening position and the outstanding top-ups** |
| A1.9 | 9PSB pooled float | 🚫 BLOCKED — no provider balance endpoint. **Not an entry criterion**; see "What is deliberately not required" |

**A1.8 is the only open internal item and it is a data-entry task, not a code task.** Until an
operator records the opening position, the reconciliation correctly reports `DRAWDOWN_RECONCILED` with
the whole history of top-ups as the delta.

### A2. Amount validation is the single authority

| # | Item | Status |
|---|---|---|
| A2.1 | One validator for every money input | ✅ 9 call sites |
| A2.2 | No route parses a client amount itself | ✅ guard test |
| A2.3 | Precision, range and storability enforced centrally | ✅ incl. signed mode for adjustments |

### A3. The known enforcement defects are fixed and cannot return

| # | Item | Status |
|---|---|---|
| A3.1 | The guard reads the merged balance, not the upsert delta | ✅ `AFTER`, not `BEFORE` |
| A3.2 | Real-PostgreSQL regression proving a legitimate debit is not refused | ✅ mutation-verified |
| A3.3 | Customer negativity does not depend on account creation order | ✅ flag no longer read for customer accounts |
| A3.4 | A missing authority config reads as REPORT, never ENFORCE | ✅ both triggers |

### A4. The pipeline actually runs the proofs

| # | Item | Status |
|---|---|---|
| A4.1 | Every financial suite runs in `pnpm -r test` | ✅ |
| A4.2 | The real-PostgreSQL proofs run in `ci.yml` and `verify.sh` | ✅ |
| A4.3 | A gated suite cannot be added and silently never run | ✅ guard test, mutation-verified |
| A4.4 | GitHub Actions executes the pipeline | 🚫 BLOCKED on Actions billing |

**A4.4 does not block the window.** The gates run locally and the owner has stated billing will be
resolved before go-live. It is recorded so the window's evidence is never mistaken for CI-verified.

### A5. Observability is in place before the window, not during it

| # | Item | Status |
|---|---|---|
| A5.1 | `ledger_authority_violation` populated by the Stage 1 constraint | ✅ |
| A5.2 | `ledger_verification_incident`, one OPEN per kind, alert-once | ✅ |
| A5.3 | Ledger verification sweep every 30 minutes | ✅ |
| A5.4 | VAS prepaid sweep every 60 minutes | ✅ |
| A5.5 | A baseline snapshot taken on day 0 and archived | ⬜ **do this as the first act of the window** |

---

## Part B — the exact evidence required during the window

**Duration: 14 consecutive days of real production traffic.** Not compressible. If the deployment is
interrupted, the clock restarts — a window with a gap is not a 14-day observation.

Each item below states the query or artefact that produces it. Anything that cannot be produced this
way is NOT PROVEN and must be reported as such.

### B1. All 13 money paths observed

For each of the 13 debit paths, at least one real customer transaction, evidenced by a `transactions`
row with its journal entry:

```sql
SELECT t.type, count(*) AS observed, min(t.created_at), max(t.created_at)
  FROM transactions t
  JOIN ledger_transactions lt ON lt.ref = 'tx:' || t.id
 WHERE t.created_at >= :window_start
 GROUP BY t.type ORDER BY observed;
```

Report as a 13-row table, one per path, with the count. **A path with zero observations is reported
NOT PROVEN by name** — never as "no issues found". The 13 paths are the ones inventoried in
`docs/ledger-phase-2-authoritative-plan.md`; a path exercised only in staging is listed separately and
does not count.

### B2. Zero reconciliation findings

```sql
SELECT kind, severity, status, check_count, first_detected_at, detail
  FROM ledger_verification_incident
 WHERE first_detected_at >= :window_start ORDER BY first_detected_at;
```

Required: **zero rows**, for all seven ledger kinds and all three VAS kinds. Any row ends the window;
it does not reduce to a note. An incident that is investigated and resolved still ends the window,
because the window is evidence of a clean period and that period was not clean.

### B3. Zero unexpected journal / stored-balance divergence

```sql
SELECT * FROM ledger_authority_violation;
```

Required: **zero rows** at every daily check, and zero cumulative over the window. This is the direct
output of the Stage 1 constraint in REPORT mode and is the single most important artefact — it is the
measurement that says the flip would have been safe.

### B4. One debit/credit per intended financial event

```sql
-- Any transactions row with more than one journal transaction, or none.
SELECT t.id, t.type, count(lt.id) AS journal_txns
  FROM transactions t
  LEFT JOIN ledger_transactions lt ON lt.source_table = 'transactions' AND lt.source_id = t.id::text
 WHERE t.created_at >= :window_start
 GROUP BY t.id, t.type HAVING count(lt.id) <> 1;
```

Required: zero rows, **excluding** rows legitimately in `ledger_skipped_transactions` with reason
`awaiting_settlement`, which are pending and correctly unposted. Those must be listed separately with
a count, and any that remain `awaiting_settlement` for more than 24 hours are a finding.

### B5. No duplicate financial mutations

```sql
-- Idempotency holding across the window.
SELECT ref, count(*) FROM ledger_transactions
 WHERE occurred_at >= :window_start GROUP BY ref HAVING count(*) > 1;

-- And no wallet credited twice for one payment.
SELECT gateway_transaction_reference, count(*) FROM transactions
 WHERE created_at >= :window_start AND gateway_transaction_reference IS NOT NULL
 GROUP BY gateway_transaction_reference HAVING count(*) > 1;
```

Required: zero rows from both.

### B6. No unexpected enforcement failures

Required: **zero** `check_violation` errors originating from `ledger_assert_not_negative`,
`ledger_assert_balanced` or `ledger_assert_wallet_projection` in application logs over the window.

This is the criterion the `BEFORE`-trigger defect would have violated at scale, and it is why it is
listed separately from B2 — a refused customer payment is a different event from a reconciliation
finding, and it would appear in the logs rather than in an incident table.

### B7. Concurrency remains safe

Evidence, in the production data rather than from a test:

```sql
-- No wallet ever below zero, and no journal position below zero for a customer.
SELECT count(*) FROM wallets WHERE balance < 0;
SELECT a.code, b.balance_minor FROM ledger_accounts a
  JOIN ledger_account_balances b ON b.account_id = a.id
 WHERE a.owner_kind = 'CUSTOMER' AND b.balance_minor < 0;

-- Internal transfers netting to zero.
SELECT b.balance_minor FROM ledger_accounts a
  JOIN ledger_account_balances b ON b.account_id = a.id
 WHERE a.code = 'liability:internal_clearing';
```

Required: zero, zero rows, and zero respectively. Plus the adversarial harness re-run against a
throwaway copy of the production schema at the end of the window, reported as 44/44.

### B8. Journal and maintained balance remain consistent

```sql
-- The maintained position vs a rebuild from the immutable entries, per wallet.
SELECT w.id,
       ledger_wallet_balance_minor(w.id)            AS maintained,
       ledger_wallet_balance_recomputed_minor(w.id) AS rebuilt,
       ROUND(w.balance * 100)::bigint               AS stored
  FROM wallets w
 WHERE w.currency = 'NGN'
   AND (ledger_wallet_balance_minor(w.id) <> ledger_wallet_balance_recomputed_minor(w.id)
     OR ledger_wallet_balance_minor(w.id) <> ROUND(w.balance * 100)::bigint);
```

Required: **zero rows**. All three figures agreeing for every wallet is the precondition for the flip,
because it is what makes the flip a change of authority and not a change of value.

### B9. Alerts remain clean

Required: zero `ledger_verification_failed` and zero `vas_prepaid_reconciliation_failed` security
events over the window:

```sql
SELECT type, severity, created_at, details FROM security_events
 WHERE type IN ('ledger_verification_failed','vas_prepaid_reconciliation_failed')
   AND created_at >= :window_start ORDER BY created_at;
```

Also required: the sweeps demonstrably **ran** throughout. A clean alert table because a sweep stopped
is the failure mode this whole exercise was built to end, so the evidence must include the sweep's own
completion log lines for each day — absence of alerts is only meaningful alongside proof of presence.

---

## Part C — what must be presented for approval

A single report containing:

1. Window start and end timestamps, and confirmation of no deployment gap.
2. B1's 13-row table, with any unobserved path named as NOT PROVEN.
3. B2–B9 results, each with the query output, not a summary of it.
4. Daily `ledger_authority_violation` counts (14 zeros, or the window failed).
5. The VTpass reconciliation status on the final day, with `unexplainedDeltaMinor`.
6. The 9PSB position, restated as BLOCKED with its current unbacked figure.
7. An explicit statement of anything NOT PROVEN.

**Then stop.** ENFORCE is not enabled without the owner's explicit approval after reading that report.

---

## What is deliberately NOT required to enter Stage 3

Stated so it cannot be argued either way later:

- **9PSB pooled-float reconciliation.** A journal can be authoritative for what customers are owed
  while the backing position is still being built. These are independent, and both are required before
  *production-ready* — but only the first is required for Stage 3. Making the flip wait on a provider
  would mean waiting indefinitely for something unrelated to the flip's own risk.
- **GitHub Actions executing the pipeline.** Recorded as blocked; the gates run locally and the owner
  has stated billing will be resolved before go-live.
- **A zero `unexplainedDeltaMinor` on the VTpass float.** Desirable and now achievable, but it measures
  a provider float, not customer balance authority.

## What would abort the window

Any one of these, immediately, with the clock restarting after the cause is fixed and understood:

- any row in `ledger_authority_violation`
- any `ledger_verification_incident`
- any `check_violation` from a journal guard on a live money path
- any wallet or derived customer position below zero
- `liability:internal_clearing` non-zero at a daily check
- a sweep failing to run for more than one interval

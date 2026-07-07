---
name: Pending transfer reconciliation
description: Safe auto-resolve of stuck "pending" bank transfers — never blind-refund
---

# Pending bank-transfer reconciliation

Bank transfers (`bank_transfers` table) start `pending`; provider SUCCESS → `completed`.
Stuck-pending transfers are settled by a 5-min cron (`startTransferReconciliation`) plus an
admin endpoint (`POST /api/admin/transfers/:id/requery`, list at `GET /api/admin/transfers/pending`).

**Rule: never refund a transfer without an explicit provider FAILED/REVERSED verdict.**

**Why:** A provider disbursement can succeed while the app loses the response before storing
the reference. Blind-refunding "no reference" transfers on a timeout can double-pay (money left
the bank AND we credited the wallet back). This was caught in code review as a severe money bug.

**How to apply:**
- The Monnify dispatch `reference` MUST stay deterministic (`PP-XFER-<transfer.id>`, same as the
  idempotencyKey) so a lost response can always be reconciled by requerying — never guessed.
- Reconcile by `t.monnifyReference || PP-XFER-<id>`. SUCCESS→complete, FAILED/REVERSED→refund,
  PENDING or any requery error (not-found/transient)→do NOT refund, escalate to admins after ~60min.
- Auto-reverse without a provider verdict is only safe when Monnify is fully DISABLED (dev/manual
  mode) — no real disbursement can have happened.
- Manual admin `forceReverse` is a deliberate human override, offered only when the provider is
  unreachable/has no record; requires operator confirmation.
- Refund is atomic + idempotent via `storage.failAndRefundTransfer(id, reason)` (locks the transfer
  row FOR UPDATE, pending-state guard, status flip + wallet credit + reversal tx in one db.transaction).

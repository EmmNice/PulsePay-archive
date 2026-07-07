---
name: Pending transfer reconciliation + refund approval
description: Stuck "pending" bank transfers — flag only, never auto-credit; all refunds admin-approved
---

# Pending bank-transfer reconciliation & refunds

Bank transfers (`bank_transfers`) start `pending`; provider SUCCESS → `completed`.
The debit is a direct wallet balance update PLUS a `transactions` row of `type: "bank_transfer"`
(status "completed") for wallet history. `bank_transfers.status` is the source of truth.

## Golden rule: money is NEVER auto-credited. Every refund is admin-approved, applied once.

**Why:** A provider payout can succeed while the app loses the response. Auto-refunding on a
timeout can double-pay (money left the bank AND we credited the wallet back). The owner also
explicitly requires that any refund be approved on the admin panel before it hits a wallet, and
that a refund can never be applied more than once.

## Flow (two stages, separated)
1. **Detect → flag (no money):** cron (`startTransferReconciliation`, 5-min) and admin requery
   both only ever call `storage.flagTransferForRefund` → sets `status='failed'`,
   `refundStatus='REQUESTED'`. Never credits. Requery resolves STATUS only:
   provider SUCCESS→completed, FAILED/REVERSED→flag, still-PENDING/unreachable→leave/escalate.
   Dispatch reference is deterministic (`PP-XFER-<id>`, = idempotencyKey) so a lost response can
   always be requeried by `t.monnifyReference || PP-XFER-<id>`.
2. **Approve (the ONLY crediting path):** `storage.approveTransferRefund(id, adminId)` — finance-admin
   gated (`isFinanceAdminMiddleware`), row-locked `FOR UPDATE`, guarded on `refundStatus==='REQUESTED'`
   (so repeat/concurrent calls can't double-credit), status flip + wallet credit + reversal tx in ONE
   db.transaction. `rejectTransferRefund` moves no money.

## Double-credit guard (critical)
The generic `POST /api/admin/transactions/:txId/refund` (→ `storage.refundTransaction`) must REFUSE
`type === "bank_transfer"` rows — it throws `BANK_TRANSFER_REFUND_BLOCKED` (route → 409). Otherwise an
admin could refund the transfer's wallet-history row there AND approve the transfer refund = double pay.
Bank transfers are refundable ONLY through flag→approve. That generic endpoint is also finance-admin gated.

## Admin UI (Admin.tsx, transactions tab)
- "pending transfers need review" panel: Check with provider (requery) + Flag for refund (needs approval).
- "refunds awaiting approval" panel: Approve (credits, confirm dialog) / Reject.

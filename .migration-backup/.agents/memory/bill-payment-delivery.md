---
name: Bill payment delivery (Monnify VAS) money-safety
description: How airtime/data/electricity/cable delivery, auto-refund, and reconciliation stay exactly-once
---

# Bill payment delivery — money safety

Provider: Monnify Bills Payment (VAS). Built on the payment-abstraction principle so another VTU provider can be swapped in. API contract lives in `monnify-bills-api.md`.

## Core flow
Handlers debit the wallet FIRST, then call `deliverBill()` (server/monnify-bills.ts). deliverBill returns one of: `delivered | pending | refunded | unconfigured`, and durably records provider state on the debit transaction row (reuses `transactions.status` + `transactions.monnifyTransactionReference` — no extra columns).
- delivered → status `completed` + providerRef
- pending (vend confirmed IN_PROGRESS but not terminal) → status `processing` + our reference
- refunded (confirmed FAILED, or vend error where requery can't confirm it landed) → status `refunded` + exactly-once credit
- unconfigured (provider off or productKey not mapped) → NO status change; handler keeps pre-existing manual/pending behaviour

**Never deliver AND refund the same tx.** Uncertain outcomes (IN_PROGRESS unresolved, or vend threw + requery returns IN_PROGRESS) → return `pending`, do NOT refund. Only a confirmed FAILED (or requery UNKNOWN meaning vend never landed) triggers refund.

## Exactly-once refund — the critical invariant
**Rule:** every bill refund is keyed on deterministic reference `REFUND-<txId>` and is enforced exactly-once at the DB level, NOT by read-then-credit.

**How:** `refundOnce()` just calls `storage.creditWallet(..., "bill_refund", { monnifyReference: "REFUND-<txId>" })`. A partial unique index `uniq_bill_refund_ref ON transactions(monnify_transaction_reference) WHERE type='bill_refund'` (created in `ensureNewColumns` in server/index.ts) makes any second insert for the same ref raise 23505, which rolls back creditWallet's whole transaction (balance untouched). refundOnce catches 23505 / duplicate-key and returns false.

**Why:** a plain read-check-then-credit has a TOCTOU race — inline refund, worker tick, and self-heal can all fire near-simultaneously and double-credit. The unique index is the only sound gate. Do NOT revert refundOnce to a SELECT-first check.

## Reconciliation worker (`reconcilePendingBills`, 10-min interval + boot)
- Scans `status='processing'` bill debits older than 3 min (NO upper age bound — a processing row means Monnify confirmed IN_PROGRESS, so keep requerying until terminal; aging-out would strand funds). Escalates via console.error after 24h still-unresolved.
- SUCCESS → conditional flip processing→completed. FAILED → conditional claim flip processing→refunded (only one tick wins) then refundOnce.
- Self-heal pass: NOT-EXISTS query finds `refunded` bill debits missing their `REFUND-<id>` credit (crash between flip and credit) and completes the refund. Idempotent via the same unique index.

## Gotchas
- The app connects via `PRIMARY_DATABASE_URL` (falls back to DATABASE_URL). Shell `$DATABASE_URL` may point to a DIFFERENT/empty DB — always use PRIMARY_DATABASE_URL when inspecting the live schema.
- Product codes are dynamic per Monnify environment → admin-configurable JSON in `bank_controls` key `bills_product_map`. Corrupt JSON logs a LOUD `[BillsConfig] CRITICAL` and disables live vending (falls back to manual path), never silently vends wrong.
- Two external prereqs before delivery works: Monnify must ACTIVATE Bills Payment on the merchant account, and admin must discover real biller/product codes (GET /api/admin/bills/catalog) and save mapping (PUT /api/admin/bills/mapping).

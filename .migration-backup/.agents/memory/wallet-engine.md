---
name: Wallet atomicity
description: debitWallet and creditWallet use SELECT FOR UPDATE inside db.transaction
---

Pattern: `await tx.execute(sql\`SELECT id FROM wallets WHERE id = ${walletId} FOR UPDATE\`)` before the UPDATE.

**Why:** Prevents race conditions where concurrent requests read the same balance and both pass the balance check before either commits the debit.
**How to apply:** Any new wallet operation that reads-then-writes balance must be inside db.transaction with a FOR UPDATE lock.

## Multi-step money ops must NOT call creditWallet/debitWallet inside another transaction
`creditWallet` and `debitWallet` each open their OWN `db.transaction`. Calling them from inside another `db.transaction` runs them on a **separate connection** → the two are NOT atomic together (an outer rollback won't undo the inner commit, and a failure between them strands money).

**Why:** A refund that marked a tx refunded and then called `creditWallet` separately could leave the tx flagged refunded with no payout (or double-pay on concurrent clicks). Same class of bug for vault withdrawal (vault marked broken, no wallet credit).
**How to apply:** For any operation that touches >1 row atomically (refund, vault withdraw, transfers), inline the wallet `SELECT … FOR UPDATE` + balance UPDATE + `transactions` insert (+ any `platformRevenue` insert) **directly inside the single outer `db.transaction`**. Do the idempotency/claim check (conditional UPDATE … RETURNING, or FOR UPDATE + re-check) in that same tx. See `storage.refundTransaction` and `storage.withdrawFromVault` as the reference implementations.

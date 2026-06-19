---
name: Wallet atomicity
description: debitWallet and creditWallet use SELECT FOR UPDATE inside db.transaction
---

Pattern: `await tx.execute(sql\`SELECT id FROM wallets WHERE id = ${walletId} FOR UPDATE\`)` before the UPDATE.

**Why:** Prevents race conditions where concurrent requests read the same balance and both pass the balance check before either commits the debit.
**How to apply:** Any new wallet operation that reads-then-writes balance must be inside db.transaction with a FOR UPDATE lock.

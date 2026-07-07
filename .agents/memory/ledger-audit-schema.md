---
name: Transactions ledger audit schema + zero-trust funding
description: Ledger audit columns, the .returning() schema-drift trap, atomic KYC-cap credit, and Monnify webhook zero-trust amount handling.
---

## The `.returning()` schema-drift trap (bit us hard)
Drizzle's `.returning()` with no args selects EVERY column declared in the schema for that table. If `shared/schema.ts` declares a column that does NOT physically exist in the DB, every insert/update on that table throws `column "<x>" of relation "transactions" does not exist` — even when you never reference that column in `.values()`.
- **Why it hid:** the transactions table had `assigned_admin_id`/`transfer_note` in schema.ts but not in the actual DB; `creditWallet`/`debitWallet` still used `.returning()`, so any real money credit/debit would have failed — it just wasn't exercised at boot.
- **How to apply:** when adding columns to a table that is written via `.returning()`, ALWAYS add them to `ensureNewColumns()` in `server/index.ts` (idempotent `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`, runs every boot incl. prod). That routine is the production migration path — not `drizzle-kit push` (which prompts interactively for renames). Also heal any pre-existing drift you discover in the same pass.

## Ledger audit columns
`transactions` carries: `wallet_transaction_reference` (uuid, defaultRandom, unique — public audit ref), `monnify_transaction_reference` (provider ref), `available_balance_before/after` (numeric 12,2 snapshots), `direction` ('CREDIT'|'DEBIT'). `creditWallet`/`debitWallet` derive before/after from the post-mutation `updated.balance` (before = after ∓ amount) and take an optional `opts.monnifyReference`.

## Atomic KYC balance-cap credit (TOCTOU)
`creditWallet` takes `opts.capLimit`. Enforcement lives in the SAME locked UPDATE: `WHERE id = ? AND balance + amount <= cap` (skipped when cap is undefined or `Number.MAX_SAFE_INTEGER`). If no row updates and the wallet exists → throw `CAP_EXCEEDED`. Never read balance then credit in separate statements — that's a TOCTOU race a concurrent credit can slip through.
**Why:** KYC receiving caps are regulatory; check+credit must be one atomic op under the row lock.

## Monnify webhook zero-trust amount
Credit the SERVER-VERIFIED amount from `queryTransaction` (paymentStatus must be PAID), never the webhook payload amount (spoofable). Pre-ack cap check (Step 2) compares against NET incoming (gross − inbound fee). Post-verify (Step 4b) passes `capLimit` into `creditWallet`; on `CAP_EXCEEDED` it cannot HTTP-reverse post-ack, so it skips crediting and flags the log for manual reconciliation.

## Fee engine is disabled-by-default
`server/fees.ts` (inbound funding fee, VAS convenience fee, KYC lookup fee) reads live config from `bank_controls` via `server/controls.ts`. Every helper returns 0 when its flag is off — `inbound_fee_enabled=false`, `vas_convenience_fee_enabled=false`, `absorb_kyc_costs=true` by default — so wiring them into money paths is a genuine no-op until an admin toggles them. `monnifyDisbursementCost(amount)` tiers provider cost 10/20/40 for wholesale-margin logging.

import { pgTable, uuid, text, serial, integer, boolean, timestamp, numeric, varchar, jsonb, uniqueIndex, index, check, date } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { users } from "./models/auth";
import { relations, sql } from "drizzle-orm";

export * from "./models/auth";
export * from "./models/chat";

// ── Wallets ─────────────────────────────────────────────────────────────────
export const wallets = pgTable("wallets", {
  id: serial("id").primaryKey(),
  userId: text("user_id").notNull().unique().references(() => users.id),
  balance: numeric("balance", { precision: 10, scale: 2 }).default("0.00").notNull(),
  currency: text("currency").default("NGN").notNull(),
});

// ── Transactions ─────────────────────────────────────────────────────────────
// ── PERFORMANCE NOTE for the indexes at the bottom of this table ──────────────
//
// `transactions` is the largest table in the system and sits on the two hottest
// customer read paths (history, and the money summary). It declared NO index of any
// kind beyond the primary key and a unique on `wallet_transaction_reference`.
//
// Every read of a customer's ledger is `WHERE from_wallet_id = $1 OR to_wallet_id = $1`
// followed by `ORDER BY created_at DESC` (see `walletStatementScope` in storage.ts), so
// without an index that is a sequential scan of the whole table plus an in-memory sort —
// on every request, for every customer, and the web client was polling it every 8
// seconds.
export const transactions = pgTable("transactions", {
  id: serial("id").primaryKey(),
  // Immutable public reference for every ledger row (audit + reconciliation).
  walletTransactionReference: uuid("wallet_transaction_reference").defaultRandom().notNull().unique(),
  // Provider-side reference, whichever gateway handled the movement
  // (9PSB transactionId / Flutterwave flw_ref / internal REFUND-<id>).
  // Provider-neutral by design — renamed from monnify_transaction_reference
  // when Monnify was removed (2026-08-12).
  gatewayTransactionReference: text("gateway_transaction_reference"),
  fromWalletId: integer("from_wallet_id").references(() => wallets.id),
  toWalletId: integer("to_wallet_id").references(() => wallets.id),
  amount: numeric("amount", { precision: 10, scale: 2 }).notNull(),
  // Running-balance snapshots captured atomically inside the wallet mutation.
  availableBalanceBefore: numeric("available_balance_before", { precision: 12, scale: 2 }),
  availableBalanceAfter: numeric("available_balance_after", { precision: 12, scale: 2 }),
  // Business category (funding, transfer, airtime, ...) — kept for backward compat.
  type: text("type").notNull(),
  // Normalized money direction: 'CREDIT' | 'DEBIT'.
  direction: text("direction"),
  status: text("status").default("completed").notNull(),
  note: text("note"),
  createdAt: timestamp("created_at").defaultNow(),
  assignedAdminId: text("assigned_admin_id"),
  transferNote: text("transfer_note"),
  /**
   * Which bill provider handled this vend. NULL for anything that is not a bill, and for
   * bills that predate this column.
   *
   * ── WHY THIS HAD TO EXIST BEFORE A THIRD PROVIDER ──────────────────────────
   *
   * `psb-bills.ts` asked for it: each provider's reconciler used to identify its own rows by
   * recomputing its reference from `(kind, id)` and claiming a prefix namespace (`9P…` vs
   * `FW…`). The sweep query selects on status and type, not on prefix, so every reconciler
   * requeried every pending bill — harmless while refunds stayed idempotent, but it only
   * worked because those references were pure functions of the transaction id.
   *
   * VTpass breaks that. Its `request_id` must begin with TODAY's date in Africa/Lagos, so a
   * reference cannot be recomputed tomorrow — the stored value is the only copy, and a
   * reconciler must know which rows are its own before it can requery them. Hence a column
   * rather than a naming convention.
   */
  billProvider: text("bill_provider"),
  /**
   * ── RECONCILIATION STATE ────────────────────────────────────────────────────
   *
   * `REQUIRED | RESOLVED | EXCEPTION`, or NULL for the overwhelming majority of rows that never
   * needed reconciling. See api-server/src/migrate_reconciliation.ts for the full account.
   *
   * Deliberately SEPARATE from `status` rather than a new value in it. Both customer apps render
   * `status`, and an internal accounting state is not something a customer can act on — their
   * transaction is, correctly, still `processing`. This is the operator's view of the same row.
   *
   * It exists because both bill reconcilers used to refund an unresolved row after thirty minutes
   * with no definitive provider failure, on the assumption that "nothing was really vended". A 9PSB
   * vend takes 18-45s and succeeds, so that assumption is false often enough to hand a customer both
   * the airtime and their money back while our float paid for it.
   */
  reconciliationStatus: text("reconciliation_status"),
  /** When the provider was last asked about this row. Answers "are we still trying?". */
  lastRequeryAt: timestamp("last_requery_at"),
  /** How many times. Drives backoff and separates "gave up once" from "asked forty times". */
  requeryAttempts: integer("requery_attempts").notNull().default(0),
  /**
   * The provider's OWN last reported status, verbatim.
   *
   * `status` is our interpretation; this is the evidence it came from — and it is what keeps a
   * ledger-versus-provider disagreement investigable after the provider's records age out, which for
   * a VTpass reference is a real deadline because its request id embeds the send date.
   */
  providerStatus: text("provider_status"),
  /** Why a human is being asked to look, in words rather than a code. */
  reconciliationNote: text("reconciliation_note"),
  /**
   * The prepaid electricity token, verbatim.
   *
   * TEXT because a meter token's leading zeros are significant — it is read out and typed in, not
   * calculated with. See api-server/src/migrate_meter_token.ts for why it stopped living inside the
   * customer-facing `note`, the short version being that `getBillsPaymentStatus` returns no token at
   * all, so a vend that settles asynchronously had nowhere to record one.
   *
   * Written by whichever arrives first — the synchronous purchase reply, or 9PSB's `meterToken`
   * webhook — and never overwritten once set.
   */
  meterToken: text("meter_token"),
  /** When the token arrived, which for a webhook-settled vend is well after `createdAt`. */
  meterTokenAt: timestamp("meter_token_at"),
}, (t) => ({
  /**
   * The customer's ledger, in the order it is always read.
   *
   * TWO indexes rather than one composite, because the predicate is an OR over two
   * different columns (`from_wallet_id = $1 OR to_wallet_id = $1`). No single index can
   * serve both sides of an OR; PostgreSQL combines two with a BitmapOr instead. One
   * index on `(from, to, created_at)` would serve only the leading column.
   *
   * `created_at DESC` is part of each index so the sort is satisfied by the scan. Without
   * it the planner still has to sort the matched rows, which for an account with a long
   * history is most of the cost.
   */
  walletHistoryOutgoing: index("transactions_from_wallet_created_idx")
    .on(t.fromWalletId, t.createdAt.desc()),
  walletHistoryIncoming: index("transactions_to_wallet_created_idx")
    .on(t.toWalletId, t.createdAt.desc()),
  /**
   * The reconciliation sweeps: "pending rows older than X".
   *
   * `psb-bills.ts` and the pending-transfer cron both scan for stale rows by status and
   * age. They run on a timer over the whole table, so without this they were the most
   * expensive queries in the system despite touching almost no rows.
   */
  statusAge: index("transactions_status_created_idx").on(t.status, t.createdAt),
}));

// ── Subscriptions ─────────────────────────────────────────────────────────────
/*
 * A standing instruction to debit a wallet on a cycle.
 *
 * The billing columns below exist because `nextPaymentDate` was previously the
 * only piece of state the biller had. That made three things impossible:
 *
 *   • Distinguishing "not due yet" from "due, tried, and the wallet was empty".
 *     An underfunded subscription was retried on every hourly pass, silently and
 *     for ever, with nothing recorded and nothing told to the customer.
 *   • Knowing whether a cycle had already been charged, other than by inferring
 *     it from the date having moved. A crash between the debit and the date
 *     advance would have re-charged the customer.
 *   • Giving up. There was no terminal state, so a subscription against a wallet
 *     that would never be funded stayed in the due set indefinitely.
 */
export const subscriptions = pgTable("subscriptions", {
  id: serial("id").primaryKey(),
  walletId: integer("wallet_id").notNull().references(() => wallets.id),
  name: text("name").notNull(),
  amount: numeric("amount", { precision: 10, scale: 2 }).notNull(),
  frequency: text("frequency").default("monthly").notNull(),
  nextPaymentDate: timestamp("next_payment_date").notNull(),
  isActive: boolean("is_active").default(true).notNull(),
  createdAt: timestamp("created_at").defaultNow(),

  /**
   * Lifecycle state, independent of `isActive`.
   *
   * ACTIVE      — billing normally.
   * PAST_DUE    — a charge failed for want of funds; retries are scheduled.
   * PAUSED      — stopped BY THE CUSTOMER. Intact and resumable.
   * SUSPENDED   — retries exhausted. Billing stops; the customer can resume it.
   * CANCELLED   — ended by the customer.
   *
   * PAUSED and SUSPENDED both stop billing and differ in who decided: SUSPENDED is the engine
   * giving up after dunning and is a problem to report; PAUSED is a choice and must never be
   * shown as a failure. PAUSED did not exist, and the mobile toggle's OFF position therefore
   * called CANCEL — so "skip a month" destroyed the subscription, irreversibly, because resume
   * only accepted SUSPENDED.
   *
   * `isActive` is kept in step (false for PAUSED, SUSPENDED and CANCELLED) because
   * existing queries and the cancel route read it, and a second source of truth
   * that could disagree with this one would be worse than the duplication.
   */
  status: text("status").default("ACTIVE").notNull(),
  /** When the customer paused it. Null unless `status = 'PAUSED'`. Support/dispute evidence. */
  pausedAt: timestamp("paused_at"),

  /*
   * ── THE MANDATE: why a background job is allowed to take this money ────────
   *
   * A recurring debit has no customer present to authorise it, so the authority has to have been
   * captured once, up front, and recorded. Before these columns the authority was purely
   * implicit — "a row exists, therefore debit it, forever" — and worse, `POST /api/subscriptions`
   * took its first payment (up to ₦1,000,000) with NO PIN gate at all, the only customer-initiated
   * debit route of that size in the app without one.
   *
   * ## Why this is a RECORD and not a stored token
   *
   * The brief asked for "authorization tokens stored securely so cron jobs can process debits".
   * Storing a replayable credential is the one design to avoid here: it would be a bearer token
   * for someone else's wallet, sitting in a table, valid indefinitely, and the cron does not
   * actually need one. A background job authenticates as nobody — there is no session to attach a
   * token to and nothing to present it to. What it needs is *evidence that consent was given* and
   * *a ceiling it must not exceed*, both of which are data, not secrets.
   *
   * So: no token to leak, nothing to rotate, and the same properties the brief wanted —
   * authorised once with a PIN or biometric, replayable by the scheduler, auditable afterwards.
   */
  /** When the customer authorised this mandate. Null only on rows predating it. */
  authorisedAt: timestamp("authorised_at"),
  /** How: `pin` | `biometric` | `webauthn`. What the customer actually satisfied. */
  authorisationMethod: text("authorisation_method"),
  /**
   * The MOST this mandate may ever debit in one cycle.
   *
   * Set from the amount shown on the authorisation screen. It is the reason live re-pricing
   * (which the brief also asks for) is safe: a provider tariff rise can move the charge, but
   * never past a figure the customer agreed to. A cycle that would exceed it is refused and the
   * customer asked to re-authorise, rather than silently charged more than they consented to.
   */
  authorisedMaxAmount: numeric("authorised_max_amount", { precision: 12, scale: 2 }),

  /**
   * The cycle we have already warned about, as `YYYY-MM-DD`.
   *
   * The pre-debit sweep runs hourly, so without this it would send "please top up" every hour
   * for a day. Keyed by cycle rather than a timestamp so a retry, a restart or a second instance
   * all compute the same value and cannot re-warn.
   */
  lastWarnedCycleKey: text("last_warned_cycle_key"),

  /** Consecutive failed charges for the CURRENT cycle. Reset on success. */
  retryCount: integer("retry_count").default(0).notNull(),
  /** When the next dunning attempt becomes eligible. Null when not in dunning. */
  nextRetryAt: timestamp("next_retry_at"),
  /** Last time any charge was attempted, successful or not. */
  lastAttemptAt: timestamp("last_attempt_at"),
  /** Last time a charge succeeded. */
  lastChargedAt: timestamp("last_charged_at"),
  /** Machine-readable reason the last attempt failed, for support and metrics. */
  lastFailureReason: text("last_failure_reason"),
  /**
   * The cycle currently being billed, as `YYYY-MM-DD` of its due date.
   *
   * This is the idempotency token. A successful charge writes one
   * `subscription_billing_attempts` row with outcome CHARGED for this key, and a
   * partial unique index makes a second one impossible — so a cycle cannot be
   * charged twice even if the date advance is lost to a crash.
   */
  currentCycleKey: text("current_cycle_key"),
  updatedAt: timestamp("updated_at").defaultNow(),

  /*
   * WHAT THIS SUBSCRIPTION BUYS — the delivery target.
   *
   * Null means "debit only, deliver nothing", which is what every subscription did before
   * these columns existed: the engine took the money, wrote a ledger row and advanced the
   * date, and never called a vendor. A row named "Rent" or "School fees" is a standing
   * commitment the customer tracks and there is nothing for us to buy, so null stays a
   * legitimate, supported state rather than a migration gap to be filled in.
   *
   * It is deliberately NOT inferred from `name`. Guessing "MTN" from free text would start
   * sending money to a telco on the strength of a string the customer typed.
   *
   * `billerParams` is jsonb because the parameters differ per biller — a phone number and a
   * plan id for data, a meter number and a meter type for electricity — and a column per
   * field across four billers would be mostly nulls. It is read back untrusted and narrowed
   * by `resolveBillerTarget` (subscriptions/billerTarget.ts), which refuses to build a
   * delivery from an incomplete target instead of vending against a half-set of parameters.
   */
  billerKind: text("biller_kind"),
  billerParams: jsonb("biller_params"),
});

/**
 * Every automated billing attempt, successful or not — append-only.
 *
 * The ledger records money that moved. This records the decision to try, which is
 * the thing support and finance actually need when a customer asks why their
 * subscription lapsed: an empty `transactions` table for a cycle is
 * indistinguishable from a biller that never ran.
 *
 * `transactionId` links a CHARGED row to the ledger entry it produced, so the two
 * views reconcile without inference.
 */
export const subscriptionBillingAttempts = pgTable(
  "subscription_billing_attempts",
  {
    id: serial("id").primaryKey(),
    subscriptionId: integer("subscription_id").notNull(),
    walletId: integer("wallet_id").notNull(),
    /** `YYYY-MM-DD` of the cycle's due date — see subscriptions.currentCycleKey. */
    cycleKey: text("cycle_key").notNull(),
    /** 1 for the first try of this cycle, incrementing for each dunning retry. */
    attemptNumber: integer("attempt_number").notNull(),
    /** CHARGED | INSUFFICIENT_FUNDS | ABANDONED | ERROR | INVALID_AMOUNT */
    outcome: text("outcome").notNull(),
    amount: numeric("amount", { precision: 12, scale: 2 }).notNull(),
    /** Wallet balance observed under lock at the moment of the attempt. */
    balanceAtAttempt: numeric("balance_at_attempt", { precision: 12, scale: 2 }),
    /** Set only when outcome is CHARGED. */
    transactionId: integer("transaction_id"),
    /** Operator-facing detail. Never customer copy. */
    detail: text("detail"),

    /*
     * DELIVERY — did the thing the money bought actually arrive?
     *
     * Separate from `outcome` because they answer different questions and can disagree in
     * the one direction that matters most: CHARGED + delivery failed is money taken for
     * nothing. Folding delivery into `outcome` would either lose the charge (making the
     * cycle look unbilled, and re-billable) or lose the delivery failure.
     *
     *   null        — nothing to deliver. The subscription has no biller target, which is
     *                 the normal state for a standing commitment like rent.
     *   pending     — charged, delivery not yet attempted or still in flight. A row stuck
     *                 here is the one an operator must look at: the customer has paid and we
     *                 do not know what they got.
     *   delivered   — the provider confirmed the vend.
     *   processing  — the provider accepted but has not confirmed. NEVER refunded; the
     *                 existing bill reconciler owns it, exactly as for a manual purchase.
     *   refunded    — the provider confirmed failure and the wallet has been given back.
     *   unresolved  — we could not build a valid delivery from the stored target, so nothing
     *                 was attempted and the charge was reversed.
     */
    deliveryStatus: text("delivery_status"),
    /** The provider's own reference for the vend, for support and reconciliation. */
    deliveryRef: text("delivery_ref"),
    /** Why delivery ended the way it did. Customer-readable — it is shown to them. */
    deliveryDetail: text("delivery_detail"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("subscription_billing_attempts_sub_idx").on(table.subscriptionId, table.createdAt),
    index("subscription_billing_attempts_outcome_idx").on(table.outcome, table.createdAt),
  ],
);

// ── Durable identity verification sessions ──────────────────────────────────
// One recoverable BVN verification state per user. Sensitive identity inputs are
// encrypted before storage; OTP values are never stored.
export const identityVerificationSessions = pgTable("identity_verification_sessions", {
  userId: varchar("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  transactionRef: text("transaction_ref").notNull().unique(),
  providerTransactionRef: text("provider_transaction_ref"),
  attemptVersion: integer("attempt_version").default(1).notNull(),
  status: varchar("status").default("INITIATING").notNull(), // INITIATING | RECOVERING | PENDING_OTP | VERIFIED | FAILED | EXPIRED
  bvnEncrypted: text("bvn_encrypted"),
  dateOfBirthEncrypted: text("date_of_birth_encrypted"),
  phoneEncrypted: text("phone_encrypted"),
  gender: varchar("gender"),
  maskedPhone: varchar("masked_phone"),
  expiresAt: timestamp("expires_at").notNull(),
  retryAfter: timestamp("retry_after"),
  lastErrorCode: varchar("last_error_code"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// ── Virtual Accounts (dedicated NUBAN per user — provisioned via 9PSB) ──────
//
// WHICH PROVIDER OPENED THIS ACCOUNT IS AN EXPLICIT COLUMN. It used not to be, and
// that omission was the root cause of a financial-data isolation defect: customers
// who had migrated to 9PSB were still shown a Wema Bank NUBAN left behind by the
// retired Monnify integration, and two different customers were shown the SAME
// number. Monnify issued *collection* accounts — shared across customers by design,
// with the payer identified by a transaction reference rather than by the account
// number — so a leftover row is not merely stale, it is not addressable to one
// person at all.
//
// With no provider column the only way to tell a 9PSB row from a Monnify row was to
// regex the `bank_name` string. That is a display field: it is provider-supplied,
// environment-decorated ("Wema Bank (Dev)"), and several code paths defaulted it to
// `?? "9PSB"` when the provider omitted it — which would stamp the approved
// provider's name onto a record the approved provider never opened.
export const virtualAccounts = pgTable("virtual_accounts", {
  id: serial("id").primaryKey(),
  userId: varchar("user_id").notNull().references(() => users.id),
  accountReference: text("account_reference").notNull().unique(),
  accountName: text("account_name").notNull(),
  // The provider may return multiple bank accounts; store the primary one
  accountNumber: text("account_number").notNull(),
  bankName: text("bank_name").notNull(),
  bankCode: text("bank_code"),
  /**
   * The integration that opened this account. Authoritative.
   *
   * Values: "psb" (the only provisioner today) or "legacy" (a retired integration —
   * Monnify/Wema). Compare against `VIRTUAL_ACCOUNT_PROVIDER_PSB` below rather than
   * writing the literal, and never infer the provider from `bank_name`.
   *
   * The default is deliberately `"legacy"`, not `"psb"`. An insert that forgets to
   * state its provider produces a row that will NOT be served to a customer, which
   * is the safe direction: a missing account is recoverable (they are offered one),
   * a wrongly-attributed account number is money sent somewhere it cannot arrive.
   * `migrate_virtual_account_provider.ts` backfills existing rows.
   */
  provider: text("provider").notNull().default("legacy"),
  /**
   * The KYC tier the PROVIDER reports for this wallet, mirrored from `wallet_enquiry`.
   *
   * Distinct from `users.kyc_tier`, which is the tier PulsePay grants. Those are set by
   * different parties and they had silently diverged for every customer above tier 1: three
   * customers held tier 3 that no `wallet_upgrade` call had ever been made for, and two held a
   * locally granted tier 2, while 9PSB reported tier 1 for all of them.
   *
   * Stored as text because that is what 9PSB return (`"1"`), and because their upgrade webhook
   * already uses a different vocabulary (`"tier2"`). Kept verbatim so this stays a mirror
   * rather than an interpretation — the comparison happens in code, where it is tested.
   *
   * NULL means nobody has asked yet; `provider_tier_checked_at` is what tells the two apart.
   */
  providerTier: text("provider_tier"),
  providerTierCheckedAt: timestamp("provider_tier_checked_at"),
  /**
   * Evidence that a real upgrade request was submitted to the provider, and for which tier.
   *
   * This is the only thing that distinguishes "we asked and they have not answered" from
   * "nobody ever asked" — which was the true state of every tier-3 customer, and which
   * `users.kyc_tier` could not reveal.
   */
  providerUpgradeRequestedTier: text("provider_upgrade_requested_tier"),
  providerUpgradeRequestedAt: timestamp("provider_upgrade_requested_at"),
  // All accounts JSON (for showing all bank options)
  //
  // Monnify-era semantics: it held the several collection banks that one reference
  // could be funded through. 9PSB returns exactly one wallet, so provisioning now
  // writes a single-element array. Treat any multi-element value as legacy data.
  allAccounts: text("all_accounts"), // JSON string
  // Monnify-only concept; 9PSB has no contract code and provisioning writes null.
  // A non-null value is therefore evidence of a legacy row.
  contractCode: text("contract_code"),
  currencyCode: text("currency_code").default("NGN"),
  isActive: boolean("is_active").default(true).notNull(),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => ({
  /**
   * No two ACTIVE accounts may share a NUBAN.
   *
   * `account_number` had no constraint of any kind — only `account_reference` was
   * unique — so nothing at the database level objected to two live customers holding
   * one number, which is exactly what the Monnify collection accounts produced.
   *
   * Partial (active rows only) on purpose: retired rows are kept as financial
   * evidence and must be allowed to duplicate a number that has since been reissued.
   */
  uniqueActiveAccountNumber: uniqueIndex("virtual_accounts_active_account_number_idx")
    .on(t.accountNumber)
    .where(sql`${t.isActive}`),

  /**
   * One person, one active funding account.
   *
   * The sibling index above stops two customers sharing a NUBAN. This one stops the
   * mirror-image defect: one customer accumulating several live account numbers.
   *
   * That is not hypothetical here. Provisioning retries, an adopted 9PSB wallet found
   * by BVN after a duplicate error, and the admin repair tool all insert into this
   * table, and none of them could be stopped by the account-number index because each
   * attempt legitimately carries a DIFFERENT number. Without this index a customer can
   * end up with two live rows, `getVirtualAccount` returns whichever the planner emits
   * first, and the number on their screen can change between two page loads while money
   * sent to yesterday's number lands against a row nothing reads.
   *
   * Partial on `is_active` for the same reason as above: a customer whose account is
   * legitimately replaced keeps the old row as evidence.
   */
  uniqueActiveUser: uniqueIndex("virtual_accounts_active_user_idx")
    .on(t.userId)
    .where(sql`${t.isActive}`),
}));

/**
 * The provider identifier for accounts opened by 9PSB — the only approved
 * virtual-account provisioner.
 *
 * Exported so the schema is the single place this string is written. Every read path
 * that decides "is this the customer's real funding account?" compares against this.
 */
export const VIRTUAL_ACCOUNT_PROVIDER_PSB = "psb" as const;

/**
 * Marks an account opened by an integration that has been retired (Monnify/Wema).
 *
 * Rows carrying this are kept for reconciliation, audit and regulatory history, and
 * must never be presented to a customer or used to attribute money.
 */
export const VIRTUAL_ACCOUNT_PROVIDER_LEGACY = "legacy" as const;

// ── Bank Transfers (external disbursements via 9PSB) ───────────────────────
export const bankTransfers = pgTable("bank_transfers", {
  id: serial("id").primaryKey(),
  userId: varchar("user_id").notNull().references(() => users.id),
  walletId: integer("wallet_id").notNull().references(() => wallets.id),
  amount: numeric("amount", { precision: 10, scale: 2 }).notNull(),
  // No meaningful column default: the fee is ALWAYS computed per-transfer by
  // pricing.applyTransferFee() and supplied explicitly on insert. A non-zero
  // default here would silently invent a fee for any writer that forgot to.
  fee: numeric("fee", { precision: 10, scale: 2 }).default("0.00").notNull(),
  recipientBankCode: text("recipient_bank_code").notNull(),
  recipientBankName: text("recipient_bank_name").notNull(),
  recipientAccountNumber: text("recipient_account_number").notNull(),
  recipientAccountName: text("recipient_account_name").notNull(),
  narration: text("narration"),
  status: text("status").default("pending").notNull(), // pending | completed | failed
  /**
   * The exact correlation submitted to 9PSB as `transaction.reference` and used for TSQ.
   * PulsePay generates and commits it before dispatch; it is provider-recognised, not
   * provider-minted. Legacy rows may contain `PP-XFER-<id>` or null.
   */
  gatewayReference: text("gateway_reference"),
  /**
   * The reference a CUSTOMER sees — random, not sequential.
   *
   * `PP-XFER-<id>` is this row's primary key wrapper and it was being shown to customers with a
   * copy button, printed in statements, and sent to the provider as the transfer reference. So
   * every transfer disclosed the platform's cumulative transfer count, including to recipients.
   *
   * New rows store this same value in `gateway_reference` and send it to 9PSB. The private
   * `PP-XFER-<id>` value remains only the ledger-to-transfer join. Historical rows are not
   * rewritten: reconciliation uses their stored gateway reference, or that legacy join only when
   * no submitted reference was captured. See `transfers/publicReference.ts`.
   */
  publicReference: text("public_reference"),
  /**
   * The wallet credit that refunded this transfer, when one exists.
   *
   * A refund credit had no reference back to its transfer, so "no transfer is refunded twice" could
   * not be checked structurally. Attempting it by AMOUNT reported a double refund that had not
   * happened — transfers 3 and 4 are both ₦1,050 on one wallet, so each matched both credits, and a
   * ±2-second window failed the same way because the two refunds landed 23 ms apart.
   *
   * UNIQUE, so one credit cannot be claimed as the refund for two transfers.
   */
  refundTransactionId: integer("refund_transaction_id"),
  // Refund approval workflow: money is NEVER auto-credited. A failed transfer is
  // flagged REQUESTED and an admin must approve before the wallet is credited.
  refundStatus: text("refund_status"), // null | REQUESTED | REFUNDED | REJECTED
  refundReason: text("refund_reason"),
  /**
   * Who ASKED for the refund. NULL means system-initiated.
   *
   * The counterpart to `refundActionedBy` (who approved), and what makes "the approver must not
   * be the requester" enforceable — before this column that rule could not be checked at all,
   * because only the approver was ever recorded.
   *
   * NULL is a meaningful value, not a gap: the reconciler cron, the transfer route on a confirmed
   * provider failure, and 9PSB reversal webhooks all flag refunds with no human involved. Those
   * are approvable by any authorised admin, because there is nobody to separate them from.
   * See `approveTransferRefund`.
   */
  refundRequestedBy: varchar("refund_requested_by"),
  refundRequestedAt: timestamp("refund_requested_at"),
  refundActionedBy: varchar("refund_actioned_by"),
  refundActionedAt: timestamp("refund_actioned_at"),
  /**
   * When the reconciler raised this transfer as stuck, so it is raised ONCE.
   *
   * This lived in a `new Set<number>()` inside the reconciler's closure. That made the dedupe
   * process-local: every deploy and every crash emptied it, and the next pass re-raised a
   * `transfer_stuck_pending` event at severity `high` for every transfer still pending —
   * including ones an admin was already working. Alert noise on the money-out path is how a
   * real alert gets skimmed past.
   *
   * A timestamp rather than a boolean because "when did we first notice" is the question an
   * operator actually asks, and because it survives the restart that the Set did not. NULL
   * means never escalated.
   */
  stuckEscalatedAt: timestamp("stuck_escalated_at"),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => ({
  /** The customer's transfer history — unindexed and unbounded before this. */
  byUser: index("bank_transfers_user_created_idx").on(t.userId, t.createdAt.desc()),
  /** The stale-pending reconciliation sweep, which runs on a timer over the whole table. */
  statusAge: index("bank_transfers_status_created_idx").on(t.status, t.createdAt),
  /**
   * Both partial, because both columns are nullable and only the present values must be unique.
   * A plain unique index would treat every NULL as distinct anyway on Postgres, but saying
   * `WHERE … IS NOT NULL` states the intent rather than relying on that.
   */
  uniquePublicReference: uniqueIndex("bank_transfers_public_reference_key")
    .on(t.publicReference)
    .where(sql`public_reference IS NOT NULL`),
  uniqueRefundTransaction: uniqueIndex("bank_transfers_refund_txn_key")
    .on(t.refundTransactionId)
    .where(sql`refund_transaction_id IS NOT NULL`),
}));

// ── Virtual Cards (the issuer) ──────────────────────────────────────────────────
export const virtualCards = pgTable("virtual_cards", {
  id: serial("id").primaryKey(),
  userId: varchar("user_id").notNull().references(() => users.id),
  cardId: text("card_id").notNull().unique(), // the issuer card ID
  maskedNumber: text("masked_number"), // e.g. •••• •••• •••• 1234
  expiryMonth: text("expiry_month"),
  expiryYear: text("expiry_year"),
  cardType: text("card_type").default("VISA"),
  currency: text("currency").default("USD"),
  balance: numeric("balance", { precision: 10, scale: 2 }).default("0.00").notNull(),
  nameOnCard: text("name_on_card"),
  /*
   * PulsePay's view of the card.
   *
   * Settled: active | frozen | terminated
   * Pending: freeze_pending | unfreeze_pending | termination_pending
   *
   * The pending states exist because a card action is NOT complete when this
   * column changes — it is complete when the issuer agrees. Without them, PulsePay
   * recorded a card as frozen while it was still unblocked at the issuer, and told
   * the customer they were protected when they were not.
   *
   * `isUsable()` in api-server/src/cards/status.ts treats every pending state as
   * unusable, on purpose.
   */
  status: text("status").default("active").notNull(),
  /**
   * Confidence that `status` matches the issuer: CONFIRMED | PENDING | FAILED | UNKNOWN.
   * A divergence must never be hidden, so this is a first-class column rather
   * than something inferred from timestamps.
   */
  syncStatus: text("sync_status").default("CONFIRMED").notNull(),
  /** Attempts made to settle the current pending operation. Drives backoff. */
  syncAttempts: integer("sync_attempts").default(0).notNull(),
  /** Last provider error, so an admin can see WHY sync failed. */
  syncLastError: text("sync_last_error"),
  /** Earliest time the reconciler should retry. */
  syncNextRetryAt: timestamp("sync_next_retry_at"),
  /** Which the issuer operation is outstanding, e.g. "POST /cards/{id}/block". */
  pendingOperation: text("pending_operation"),
  /**
   * Why the card is not active — CUSTOMER | ADMIN_RISK | FRAUD_ENGINE | NSF |
   * PIN_LOCKOUT | DEVICE_COMPROMISE | ISSUER. Decides whether the customer may
   * lift the freeze themselves: a card frozen for suspected fraud must not be
   * unfreezable by the same session that triggered the suspicion.
   */
  freezeReason: text("freeze_reason"),
  /** userId or adminId that caused the current non-active state. */
  frozenBy: text("frozen_by"),
  frozenAt: timestamp("frozen_at"),
  /**
   * CONSECUTIVE protection-eligible declines, reset by a successful funding.
   *
   * Distinct from the rolling-window count in `card_failures`, and both are kept because
   * they answer different questions. The window count asks "is this card generating
   * repeated declines right now" — a rate. This asks "has the customer fixed the funding
   * problem yet" — a streak. A card that declines, is topped up, and declines again a week
   * later is not the same situation as one declining three times against an empty balance,
   * and only a streak that resets on success can tell them apart.
   *
   * Drives two escalations: the freeze (first decline) and admin review (third). Held on the
   * card rather than derived per read because the reset point is a funding event, not the
   * passage of time — there is no query over `card_failures` that can see a top-up.
   */
  consecutiveDeclines: integer("consecutive_declines").default(0).notNull(),
  /**
   * When the consecutive-decline streak reached the review threshold.
   *
   * A timestamp rather than a boolean so an operator can see how long a card has been
   * waiting, and so clearing it is an explicit write rather than a flag that drifts. Null
   * once the streak resets.
   *
   * This is where auto-termination would have gone. A frozen card still attracts the
   * maintenance fee (`MAINTENANCE_ELIGIBLE_STATUSES`) and a terminated one does not, so
   * terminating on the third decline would destroy the recurring revenue on the card to
   * avoid declines PulsePay already nets a margin on. A human decides instead.
   */
  declineReviewRequiredAt: timestamp("decline_review_required_at"),
  nsfDay: integer("nsf_day").default(0).notNull(), // 0=ok, 1=Day1-email, 3=Day3, 7=Day7, 14=Day14-frozen, 30=terminated
  // When the last maintenance cycle was claimed. No amount named here: the price is
  // operator-set in `card_settings.card_maintenance_fee_usd`, and this comment said "$1"
  // through three price changes.
  lastMaintenanceDate: timestamp("last_maintenance_date"),
  alertsEnabled: boolean("alerts_enabled").default(true).notNull(), // per-card Transaction Alerts toggle
  /*
   * ── Card credentials at rest ───────────────────────────────────────────────
   *
   * PAN is stored ENCRYPTED (AES-256-GCM, key from KYC_ENCRYPTION_KEY in the
   * environment — never in this database and never sent to the browser). It is
   * decrypted only inside the owner-only, rate-limited /reveal handler.
   *
   * CVV IS NOT STORED AT ALL. PCI DSS forbids retaining the card verification
   * value after authorisation, so encrypting it would still be wrong — the
   * correct fix is not to keep it. `card_cvv` is retained below only as a
   * tombstone: the PCI migration nulls it for every row and nothing writes to it.
   * Do not reintroduce CVV persistence.
   */
  fullCardNumberEncrypted: text("full_card_number_encrypted"),
  /** @deprecated plaintext PAN — migrated to fullCardNumberEncrypted and nulled. Do not read or write. */
  fullCardNumber: text("full_card_number"),
  /** @deprecated CVV must never be stored (PCI DSS). Nulled by migration; do not write. */
  cardCvv: text("card_cvv"),
  // ── Card security controls ──────────────────────────────────────────────────
  cardPinHash: text("card_pin_hash"),           // bcrypt hash of 4-digit card PIN for POS/ATM
  onlinePaymentsEnabled: boolean("online_payments_enabled").default(true).notNull(), // toggle online/e-commerce payments
  contactlessEnabled: boolean("contactless_enabled").default(true).notNull(),        // tap-to-pay toggle
  spendingLimitUsd: numeric("spending_limit_usd", { precision: 10, scale: 2 }),     // per-transaction USD limit (null = no limit)
  cardPinAttempts: integer("card_pin_attempts").default(0).notNull(),               // wrong PIN counter (max 3 → freeze)
  createdAt: timestamp("created_at").defaultNow(),
  // ── Lifecycle ───────────────────────────────────────────────────────────────
  // the issuer exposes no "delete my record" concept: termination is DELETE /cards/{id}
  // at the issuer, after which the card can never transact again. We must still
  // keep the row for reconciliation, chargebacks and audit, so "remove from my
  // cards" is expressed as an archive flag rather than a row deletion.
  //
  // archivedAt is ONLY ever set on an already-terminated card — it hides the card
  // from the customer's active list. It is deliberately NOT a soft-delete of the
  // card itself: it says nothing to the provider and must never be used to imply
  // the issuer forgot the card.
  archivedAt: timestamp("archived_at"),
  providerStatus: text("provider_status"), // last status string the provider reported, verbatim
  statusSyncedAt: timestamp("status_synced_at"), // when provider status was last confirmed
  /**
   * The EVENT time of the balance currently stored — the moment it describes, not the moment we
   * heard about it.
   *
   * `status_synced_at` is a receipt clock: both Swerv webhook handlers set it to `new Date()`.
   * That cannot order two deliveries against each other, and Swerv fire `card.updated` and
   * `card.transaction` for one movement milliseconds apart with no ordering guarantee. Storing
   * the provider's own `updated_at` here lets the balance write refuse a delivery that
   * describes an older moment than the figure already held, instead of rolling it backwards.
   */
  balanceSyncedAt: timestamp("balance_synced_at"),
  /**
   * The issuer that actually holds this card: `the issuer` | `swerv` | `psb`.
   *
   * Set at issuance and never changed afterwards. Before this column existed the
   * issuer was re-derived from `currency` on every call
   * (`cardProviderNameFor(card.currency)`), which is correct only while a currency
   * has one issuer for all time. It does not: USD issuance is moving from the issuer
   * to Swerv. Under the old scheme, flipping `PROVIDER_CARD_ISSUING_USD` would
   * retroactively re-address every USD card ever issued — so freezing a legacy
   * the issuer card would send its the issuer card id to Swerv, take a 404, and mark the
   * card FAILED while leaving it perfectly spendable at the issuer.
   *
   * NULL means "issued before this column existed" and callers should fall back to
   * resolving by currency. Fabricated `MOCK-`/`PENDING-` cards are deliberately
   * left NULL: they exist at no issuer, which is exactly what
   * `lifecycle.isProviderBackedCard` already assumes.
   */
  provider: text("provider"),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (t) => ({
  /** GET /api/cards — one query per card screen, previously a full scan. */
  byUser: index("virtual_cards_user_created_idx").on(t.userId, t.createdAt.desc()),
  /** Reconciliation and admin views that sweep one issuer's estate. */
  byProvider: index("virtual_cards_provider_idx").on(t.provider),
}));

/**
 * A PulsePay user's identity at a card issuer.
 *
 * ## Why this is a table and not more columns on `users`
 *
 * Issuer identity used to live in two vendor-named columns on `users`, holding one
 * issuer's customer id and its KYC verdict, read from roughly ten places including a
 * webhook's `WHERE <vendor>_customer_id = ...` owner lookup. With one issuer that was
 * merely ugly. With two it is wrong: the second issuer's customer id written into the
 * first issuer's column would be found by the first issuer's handler and treated as
 * its own, and a user with an identity at both has nowhere to put the second.
 *
 * Those columns are gone from the model as of 2026-09-07, along with the issuer that
 * was the last thing writing them. This table is now the only place an issuer identity
 * lives. The columns themselves remain in the database, unread, because an audit trail
 * should outlive the integration that produced it.
 *
 * ## PulsePay user ids stay primary
 *
 * `users.id` is the only identifier PulsePay reasons about internally. A provider
 * customer id is a foreign identifier, looked up when we need to address that
 * provider. Hence the key order: (user_id, provider) → provider_customer_id.
 *
 * No FK to `users`: this is written from adapter and webhook paths that must not
 * fail on a race with account deletion, and an orphaned row is inert.
 */
export const providerCustomers = pgTable("provider_customers", {
  id: serial("id").primaryKey(),
  userId: varchar("user_id").notNull(),
  /** `the issuer` | `swerv` | `psb` — matches ProviderName. */
  provider: text("provider").notNull(),
  /** The id this user has at that provider. */
  providerCustomerId: text("provider_customer_id").notNull(),
  /** Provider-reported status, verbatim. Null when never reported. */
  status: text("status"),
  /** Provider-reported KYC tier, verbatim. Null when the provider has no tiers. */
  tier: text("tier"),
  /**
   * The highest PulsePay KYC tier successfully synchronised to this provider.
   *
   * PulsePay's own view of what the provider has been told, as distinct from
   * `status`/`tier`, which are the provider's verbatim answers. Both are needed:
   * card eligibility requires that we sent Tier 2 *and* that the provider then
   * reported the customer usable, and conflating the two would let "we submitted
   * it" pass for "they accepted it".
   */
  syncedKycTier: integer("synced_kyc_tier"),
  /**
   * Whether the provider considers this customer ready to be issued a card.
   *
   * Derived from the provider's own status/tier by the adapter, never assumed from
   * a successful submission. Null means "not yet known".
   */
  cardEligible: boolean("card_eligible"),
  /** When the provider last told us something about this customer. */
  lastSyncedAt: timestamp("last_synced_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => ({
  /**
   * One identity per user per provider. This is also the concurrency control:
   * `saveProviderCustomer` upserts through `ON CONFLICT (user_id, provider)`, so
   * two simultaneous card creations for the same user cannot create two customers.
   */
  uniqueUserProvider: uniqueIndex("provider_customers_user_provider_idx").on(t.userId, t.provider),
  /** Reverse lookup for webhooks, which know the provider's id and not ours. */
  byProviderCustomer: index("provider_customers_provider_customer_idx").on(
    t.provider,
    t.providerCustomerId,
  ),
}));
export type ProviderCustomer = typeof providerCustomers.$inferSelect;

/**
 * Outbox for synchronising APPROVED KYC tiers to a card provider.
 *
 * ## Why an outbox and not a direct call
 *
 * The requirement is that a customer's KYC is already prepared and verified at the
 * card provider *before* they ask for a card, so issuance never starts KYC from
 * zero. That means the sync is triggered by a tier approval — inside the same
 * request (or webhook) that grants the tier — and must not be able to fail that
 * approval. Two prior attempts at this in `routes.ts` were bare `setImmediate`
 * blocks whose errors were `console.warn`ed, so a provider outage silently left the
 * customer unregistered with no record that it had ever been tried.
 *
 * A row here is durable, retryable and observable: `attempts`, `nextAttemptAt` and
 * `lastError` mirror the push-notification outbox, and `status` is what an operator
 * queries to answer "which customers are not ready at the provider, and why".
 *
 * ## Idempotency
 *
 * `UNIQUE (user_id, provider, tier)` is the guarantee. A tier is approved once, and
 * the tier-approval paths can fire more than once for the same user — the 9PSB
 * webhook and the hourly reconciler both funnel through `applyAccountUpgrade`, and a
 * redelivered webhook re-runs it. Enqueueing is therefore an upsert that does
 * nothing when a row already exists, so at most one sync per (user, provider, tier)
 * is ever performed however many times approval is observed.
 *
 * ## What is deliberately NOT stored here
 *
 * No KYC data. The row records *that* tier N should be synced for this user, not
 * what was in it. The payload is rebuilt from the authoritative `users` columns at
 * send time, with PII decrypted only at that moment — so this table can never
 * become a second copy of a BVN, and a stale row cannot send stale identity.
 */
export const cardKycSync = pgTable("card_kyc_sync", {
  id: serial("id").primaryKey(),
  userId: varchar("user_id").notNull(),
  /** `swerv` | `the issuer` — matches ProviderName. */
  provider: text("provider").notNull(),
  /** The PulsePay KYC tier that was approved and is being synced (1, 2 or 3). */
  tier: integer("tier").notNull(),
  /**
   * `pending` → due for an attempt
   * `synced`  → the provider accepted it
   * `failed`  → retrying; see attempts/nextAttemptAt
   * `abandoned` → gave up after the attempt budget; needs an operator
   * `skipped` → deliberately not sent (e.g. provider not configured)
   */
  status: text("status").default("pending").notNull(),
  attempts: integer("attempts").default(0).notNull(),
  nextAttemptAt: timestamp("next_attempt_at").defaultNow().notNull(),
  /** Per-row claim. A crashed worker's lease expires and another worker can recover it. */
  claimToken: uuid("claim_token"),
  leaseExpiresAt: timestamp("lease_expires_at"),
  /** Set immediately before the non-idempotent FULL KYC provider call. */
  providerCallStartedAt: timestamp("provider_call_started_at"),
  /** Set only after that provider call returns acceptance. */
  providerAcceptedAt: timestamp("provider_accepted_at"),
  /** Distinct fence for non-idempotent customer creation; recovery never resubmits after start. */
  customerCreateStartedAt: timestamp("customer_create_started_at"),
  /** Set after the customer mapping has been durably persisted locally. */
  customerCreateAcceptedAt: timestamp("customer_create_accepted_at"),
  /** Absolute bound after which unresolved polling becomes operator review. */
  reviewAfter: timestamp("review_after"),
  /** Last failure reason. Never contains KYC data — see the module that writes it. */
  lastError: text("last_error"),
  /** What the provider was asked to do, for audit: e.g. `create_customer`, `submit_kyc_tier_2`. */
  operation: text("operation"),
  syncedAt: timestamp("synced_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => ({
  /** One sync per user per provider per tier — the idempotency guarantee. */
  uniqueUserProviderTier: uniqueIndex("card_kyc_sync_user_provider_tier_idx").on(
    t.userId,
    t.provider,
    t.tier,
  ),
  /** The worker's query: everything due, oldest first. */
  dueIdx: index("card_kyc_sync_due_idx").on(t.status, t.nextAttemptAt),
}));
export type CardKycSync = typeof cardKycSync.$inferSelect;

/** Durable intent and accounting boundary for asynchronous card issuance. */
export const cardIssuanceAttempts = pgTable("card_issuance_attempts", {
  id: uuid("id").defaultRandom().primaryKey(),
  userId: varchar("user_id").notNull().references(() => users.id),
  provider: text("provider").notNull(),
  currency: text("currency").notNull(),
  network: text("network"),
  status: text("status").default("QUEUED").notNull(),
  idempotencyKey: text("idempotency_key").notNull(),
  requestFingerprint: text("request_fingerprint").notNull(),
  quote: jsonb("quote").notNull(),
  issuanceFeeNgn: numeric("issuance_fee_ngn", { precision: 14, scale: 2 }).notNull(),
  walletId: integer("wallet_id").notNull().references(() => wallets.id),
  feeTransactionId: integer("fee_transaction_id").references(() => transactions.id),
  refundTransactionId: integer("refund_transaction_id").references(() => transactions.id),
  placeholderCardId: text("placeholder_card_id").notNull(),
  providerCardId: text("provider_card_id"),
  providerReference: text("provider_reference"),
  attempts: integer("attempts").default(0).notNull(),
  nextAttemptAt: timestamp("next_attempt_at").defaultNow().notNull(),
  claimToken: uuid("claim_token"),
  leaseExpiresAt: timestamp("lease_expires_at"),
  lastErrorCode: text("last_error_code"),
  lastError: text("last_error"),
  providerCalledAt: timestamp("provider_called_at"),
  providerAcceptedAt: timestamp("provider_accepted_at"),
  completedAt: timestamp("completed_at"),
  refundedAt: timestamp("refunded_at"),
  activationReviewAfter: timestamp("activation_review_after"),
  /** Legacy name: records durable outbox acceptance/deduplication, not delivery. */
  completionEmailSentAt: timestamp("completion_email_sent_at"),
  refundEmailQueuedAt: timestamp("refund_email_queued_at"),
  notificationAttempts: integer("notification_attempts").default(0).notNull(),
  notificationNextAttemptAt: timestamp("notification_next_attempt_at"),
  resolutionAction: text("resolution_action"),
  resolutionAdminId: text("resolution_admin_id"),
  resolutionReason: text("resolution_reason"),
  resolutionAt: timestamp("resolution_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => ({
  sameKey: uniqueIndex("card_issuance_attempts_user_key_idx").on(t.userId, t.idempotencyKey),
  oneOpenCurrency: uniqueIndex("card_issuance_attempts_open_user_currency_idx")
    .on(t.userId, t.currency)
    .where(sql`status NOT IN ('SUCCEEDED', 'REFUNDED', 'NEEDS_REVIEW')`),
  due: index("card_issuance_attempts_due_idx").on(t.status, t.nextAttemptAt),
  feeOnce: uniqueIndex("card_issuance_attempts_fee_tx_idx")
    .on(t.feeTransactionId)
    .where(sql`fee_transaction_id IS NOT NULL`),
  refundOnce: uniqueIndex("card_issuance_attempts_refund_tx_idx")
    .on(t.refundTransactionId)
    .where(sql`refund_transaction_id IS NOT NULL`),
}));
export type CardIssuanceAttempt = typeof cardIssuanceAttempts.$inferSelect;

/**
 * One failed or declined card authorisation, classified.
 *
 * ## Why this is a table and not a `card_transactions` row
 *
 * A declined authorisation moved no money, so it is not a ledger entry — but it does
 * carry consequences (a possible fee, a possible freeze) that have to be decided once
 * and auditable afterwards. Keeping it separate means the card ledger stays a record of
 * money and this stays a record of attempts, and neither has to be filtered out of the
 * other.
 *
 * ## The three columns that matter
 *
 * `category` is PulsePay's own classification of the provider's reason, so a fraud
 * decline is never reported to a customer as an empty balance.
 *
 * `billability` is `BILLABLE | NOT_BILLABLE | UNKNOWN` and is **evidence-based**. Swerv
 * publishes a fee for failed transactions, but that does not mean every failure carries
 * one — so this is set from what Swerv actually reported (a charge on the transaction,
 * or a `card.charges` event), never inferred from a status. `UNKNOWN` means no fee was
 * charged and none is asserted; a later `card.charges` event promotes the row to
 * `BILLABLE`, which is the reconciliation path.
 *
 * `countsTowardsProtection` records whether this failure contributed to the freeze
 * counter — stored rather than recomputed, because the eligible categories are
 * operator-configurable and a later configuration change must not retroactively rewrite
 * why a card was frozen.
 *
 * ## Idempotency
 *
 * `UNIQUE (provider, provider_event_key)` where the key is Swerv's own transaction
 * reference. A redelivered webhook cannot charge the fee twice, count the failure twice
 * or freeze the card twice, because it cannot insert a second row.
 */
export const cardFailures = pgTable("card_failures", {
  id: serial("id").primaryKey(),
  cardId: text("card_id").notNull(),
  userId: varchar("user_id").notNull(),
  provider: text("provider").notNull(),
  /**
   * The provider's unique transaction identifier — the idempotency key.
   *
   * For Swerv this is `transaction_id`, confirmed 2026-08-31 as the unique transaction id.
   */
  providerEventKey: text("provider_event_key").notNull(),
  /**
   * The provider's `reference` for the declined transaction, kept alongside the key.
   *
   * ## What this was for, and what changed
   *
   * Both identifiers were stored because it was unclear which one a `card.charges` event
   * would use to name the transaction it charged for — so `confirmFailureBillable` matched
   * on either, on the reasoning that guessing wrong would mean a fee we were charged never
   * promoting.
   *
   * Swerv answered that on 2026-08-31, and the answer was neither: `card.charges` carries no
   * identifier for the declined transaction at all. Its `reference` names the *separate fee
   * transaction* debited from PulsePay's business wallet. Card id, merchant and timestamps
   * "should not be treated as a definitive causal match".
   *
   * So this column is no longer a matching path — it is reconciliation data, which is what
   * Swerv described `reference` as in the first place. The consequence of the gap is that an
   * unattributable decline fee is absorbed by PulsePay rather than billed to a guessed
   * customer. Swerv have said they intend to expose an originating transaction id; when they
   * do, this column and `providerEventKey` are both already here to match against.
   */
  providerReference: text("provider_reference"),
  /** The provider's own reason text, verbatim, for audit and for improving the mapping. */
  providerReason: text("provider_reason"),
  /** INSUFFICIENT_FUNDS | INVALID_DETAILS | EXPIRED_CARD | UNSUPPORTED_MERCHANT | TIMEOUT | LIMIT_EXCEEDED | FRAUD | OTHER */
  category: text("category").notNull(),
  /** BILLABLE | NOT_BILLABLE | UNKNOWN */
  billability: text("billability").notNull(),
  /** Whether this failure contributed to the freeze counter, as decided at the time. */
  countsTowardsProtection: boolean("counts_towards_protection").default(false).notNull(),
  /** The attempted amount, for context. Not a ledger figure. */
  amount: numeric("amount", { precision: 14, scale: 4 }),
  currency: text("currency"),
  merchantName: text("merchant_name"),
  /** Provider-reported charge on this transaction, when it reported one. */
  providerChargeAmount: numeric("provider_charge_amount", { precision: 14, scale: 4 }),
  /** The customer fee actually charged, in USD. Null when nothing was charged. */
  customerFeeUsd: numeric("customer_fee_usd", { precision: 10, scale: 2 }),
  /** The wallet transaction that collected the fee, when it was collected immediately. */
  feeTransactionId: integer("fee_transaction_id"),
  /**
   * Outstanding customer fee in NGN, when it could not be collected at the time.
   *
   * This is the arrears the recovery path settles when the customer next funds their
   * wallet. Null or 0 means nothing is owed for this failure.
   */
  outstandingFeeNgn: numeric("outstanding_fee_ngn", { precision: 14, scale: 2 }),
  /** When the outstanding amount was recovered. Null while still owed. */
  recoveredAt: timestamp("recovered_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({
  /** The idempotency guarantee — a redelivered webhook cannot create a second row. */
  uniqueProviderEvent: uniqueIndex("card_failures_provider_event_idx").on(
    t.provider,
    t.providerEventKey,
  ),
  /** The counter query: eligible failures for one card inside the window. */
  byCardWindow: index("card_failures_card_created_idx").on(t.cardId, t.createdAt.desc()),
  /** The recovery query: who owes what. */
  byOutstanding: index("card_failures_outstanding_idx").on(t.userId, t.recoveredAt),
  /**
   * Reconciliation by the provider's own reference for the declined transaction.
   *
   * Added for a promotion lookup, on the assumption that a `card.charges` event might name
   * the reference rather than the transaction id. Swerv has since confirmed that event names
   * neither — it identifies the separate fee transaction — so this is no longer that
   * lookup's index. Kept because reconciling a failure against the provider's records by
   * reference is a real operator need, and because `confirmFailureBillable` still matches on
   * this column for the day Swerv exposes a genuine originating identifier.
   */
  byProviderReference: index("card_failures_provider_reference_idx").on(
    t.provider,
    t.providerReference,
  ),
}));
export type CardFailure = typeof cardFailures.$inferSelect;

/**
 * A card withdrawal in flight, from the moment it is authorised to the moment the
 * provider confirms it.
 *
 * ## Why this table exists
 *
 * A withdrawal used to be a single synchronous act: debit the card, call the issuer,
 * credit the wallet. That is only correct for an issuer whose HTTP 200 means "settled".
 * Swerv's does not — the withdrawal is confirmed by a later `card.transaction` webhook —
 * so between the call and the confirmation there is a real state that nothing in the
 * schema could hold. Crediting the customer's wallet in that gap would be crediting them
 * for money that had not moved.
 *
 * So: the card-balance debit is taken at authorisation and IS the hold, this row records
 * what is owed to the customer if the provider confirms, and the wallet credit happens
 * only against a confirmed row.
 *
 * ## Why the FX quote is stored here rather than recomputed
 *
 * The rate is quoted once, at authorisation, from the admin-configured rate — and honoured
 * at confirmation. Recomputing at confirmation would mean the customer is told one figure
 * and paid another whenever an operator changed the rate mid-flight. The customer never
 * supplies or influences any of these numbers; they are a snapshot of `cards/fx.ts`.
 */
export const cardWithdrawals = pgTable("card_withdrawals", {
  id: serial("id").primaryKey(),
  cardId: text("card_id").notNull(),
  userId: varchar("user_id").notNull(),
  /** The issuer that holds the card, so a legacy card is confirmed by its own provider. */
  provider: text("provider"),
  /** Amount taken off the card, in the CARD's currency. */
  amount: numeric("amount", { precision: 14, scale: 4 }).notNull(),
  currency: text("currency").notNull(),
  /**
   * The amount the provider's settling event actually reported.
   *
   * Swerv confirmed (2026-08-31) that withdrawn funds reach the business balance "net of
   * any configured withdrawal fee", so this can legitimately be LESS than `amount`. The
   * difference is Swerv's fee — our cost, not the customer's — and storing the reported
   * figure is what makes that spread reconcilable instead of an unexplained gap between
   * the card debit and the business credit.
   */
  providerSettledAmount: numeric("provider_settled_amount", { precision: 14, scale: 4 }),
  /**
   * PENDING — authorised, card debited, awaiting the provider.
   * CONFIRMED — provider confirmed; the wallet has been credited.
   * FAILED — provider refused; the hold has been released.
   * REVERSED — provider reversed a previously confirmed withdrawal.
   * NEEDS_REVIEW — indeterminate. The hold is deliberately NOT released, because the
   *   money may have moved, and releasing it would let the same balance be spent twice.
   */
  status: text("status").default("PENDING").notNull(),
  // ── The conversion, locked at authorisation ──────────────────────────────
  /** Wholesale NGN per unit of card currency. */
  fxBaseRate: numeric("fx_base_rate", { precision: 14, scale: 4 }),
  fxMarkupRate: numeric("fx_markup_rate", { precision: 10, scale: 6 }),
  /** Naira the amount is worth before the conversion fee. */
  grossNgn: numeric("gross_ngn", { precision: 14, scale: 2 }),
  /** The conversion fee, deducted from the proceeds rather than hidden in the rate. */
  feeNgn: numeric("fee_ngn", { precision: 14, scale: 2 }),
  /** What the customer receives on confirmation: gross − fee. */
  netNgn: numeric("net_ngn", { precision: 14, scale: 2 }).notNull(),
  // ── Correlation and outcome ──────────────────────────────────────────────
  /**
   * The issuer's id for the transaction our withdraw instruction created.
   *
   * Written at AUTHORISATION time, from the issuer's response — which is what distinguishes
   * it from `providerRef` below, written at confirmation from the webhook.
   *
   * This column exists because Swerv confirmed on 2026-08-31 that
   * `POST /cards/{id}/withdraw` returns a `transaction` object with an `id`, and that the
   * settling `card.transaction` webhook carries that same value in `transaction_id`. Before
   * that, the adapter believed the response was `{ message }` and nothing more, so the only
   * available correlation was card plus amount.
   *
   * Nullable, and every reader must treat it so. An issuer may return no id (the issuer), and
   * there is a real window during which a row is PENDING and this is still null: the row is
   * inserted with the hold BEFORE the issuer is called, so a fast webhook can arrive first.
   * Matching therefore prefers this column and falls back, rather than requiring it.
   */
  providerTransactionId: text("provider_transaction_id"),
  /** The provider's reference for the settling transaction. Known only on confirmation. */
  providerRef: text("provider_ref"),
  /**
   * The issuer's own reference from the withdraw response, kept for reconciliation.
   *
   * Swerv described `transaction.reference` as a secondary reconciliation identifier rather
   * than the correlation key, so it is recorded and deliberately NOT matched on: their
   * guidance was to correlate by `transaction.id`. Separate from `providerRef` because that
   * column holds what the settling webhook reported, and the point of keeping both is to be
   * able to notice when they disagree.
   */
  providerAuthReference: text("provider_auth_reference"),
  /** The PENDING `card_transactions` row this withdrawal owns. */
  cardTransactionId: integer("card_transaction_id"),
  /** The wallet credit, written only once the provider has confirmed. */
  walletTransactionId: integer("wallet_transaction_id"),
  /** Verbatim provider reason on failure, for audit. */
  failureReason: text("failure_reason"),
  confirmedAt: timestamp("confirmed_at"),
  failedAt: timestamp("failed_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => ({
  /**
   * At most one in-flight withdrawal per card.
   *
   * ## Why this is still here now that settlements can be matched by id
   *
   * Its original justification was correlation: Swerv's withdraw call was believed to return
   * no reference, so the only way to match a confirming webhook to a withdrawal was card
   * plus amount — ambiguous the moment two were in flight on one card. Swerv has since
   * confirmed the response carries `transaction.id`, so that ambiguity is no longer the
   * reason.
   *
   * It is kept because the constraint does a second job that has not changed: it makes "no
   * conflicting pending withdrawal" a database guarantee rather than a check that races two
   * concurrent requests. And the correlation argument has not disappeared so much as
   * narrowed — `provider_transaction_id` is null for the window between inserting the hold
   * and the issuer replying, and null for issuers that return no id at all, so the
   * card-and-amount fallback is still reachable and still ambiguous when it is.
   *
   * Relaxing this to allow concurrent withdrawals per card would need the fallback removed
   * first, which needs every issuer to return an id. Not the case today.
   */
  onePendingPerCard: uniqueIndex("card_withdrawals_one_pending_per_card_idx")
    .on(t.cardId)
    .where(sql`status = 'PENDING'`),
  /** One provider reference confirms one withdrawal, so a redelivery cannot confirm two. */
  uniqueProviderRef: uniqueIndex("card_withdrawals_provider_ref_idx")
    .on(t.provider, t.providerRef)
    .where(sql`provider_ref IS NOT NULL`),
  /**
   * One issuer transaction belongs to one withdrawal.
   *
   * An integrity guard on the new correlation key. If two withdrawal rows ever claimed the
   * same `transaction.id`, a single settlement would match both and the second could be
   * confirmed against the first's money. The index makes that unrepresentable.
   *
   * It also gives a useful failure: the write happens after the issuer call, so a violation
   * means the issuer handed back an id it had already used. That is worth surfacing loudly,
   * and it degrades safely — the id stays null and the fallback match still works.
   */
  uniqueProviderTransaction: uniqueIndex("card_withdrawals_provider_txn_idx")
    .on(t.provider, t.providerTransactionId)
    .where(sql`provider_transaction_id IS NOT NULL`),
  /** The reconciler's query: what has been pending too long. */
  byStatusCreated: index("card_withdrawals_status_created_idx").on(t.status, t.createdAt),
  byUser: index("card_withdrawals_user_idx").on(t.userId, t.createdAt.desc()),
}));
export type CardWithdrawal = typeof cardWithdrawals.$inferSelect;

/**
 * A recoverable debt a customer owes PulsePay, and how much of it is still owed.
 *
 * ## Why this exists rather than a straight clawback
 *
 * When a provider reverses a withdrawal it already confirmed, the naira has been in the
 * customer's wallet for hours or days and may well be spent. The three tempting responses
 * are all wrong: forcing the wallet negative invents an overdraft product nobody designed,
 * writing the loss off silently creates money, and refusing to record the reversal at all
 * leaves the ledger disagreeing with the provider.
 *
 * So the debt becomes a first-class row. It is recovered immediately if the funds are
 * there, partially if only some are, and the remainder stays visible and recoverable
 * against future credits. Nothing is ever manufactured.
 *
 * ## Why it is denominated twice
 *
 * A reversed USD withdrawal is a USD event, but what the customer actually received was
 * naira at a rate locked at authorisation. Recovering at today's rate instead would turn a
 * provider's mistake into an FX trade against the customer, so `amountNgn` and
 * `fxBaseRate` pin what was really credited and recovery uses that. `amountUsd` is kept
 * because it is the figure the provider will reconcile against.
 */
export const cardObligations = pgTable("card_obligations", {
  id: serial("id").primaryKey(),
  userId: varchar("user_id").notNull(),
  /** WITHDRAWAL_REVERSAL today. A named source rather than a free-text note. */
  source: text("source").notNull(),
  /**
   * The row this debt came from — `card_withdrawals.id` for a reversal.
   *
   * Combined with `source` it is UNIQUE, which is what makes "posted to the ledger exactly
   * once" a database guarantee rather than a convention: a redelivered reversal webhook
   * cannot create a second obligation for the same withdrawal.
   */
  sourceRef: text("source_ref").notNull(),
  cardId: text("card_id"),
  provider: text("provider"),
  /** The provider's reference for the reversing event, for reconciliation. */
  providerRef: text("provider_ref"),
  /** Human-readable reason. Never null — no debit happens without one. */
  reason: text("reason").notNull(),
  // ── What is owed ─────────────────────────────────────────────────────────
  /** The reversed amount in the card's currency, as the provider sees it. */
  amountUsd: numeric("amount_usd", { precision: 14, scale: 4 }),
  /** The naira actually credited to the customer — the authoritative debt. */
  amountNgn: numeric("amount_ngn", { precision: 14, scale: 2 }).notNull(),
  /** The rate the original credit used. Recovery honours it; see the docblock. */
  fxBaseRate: numeric("fx_base_rate", { precision: 14, scale: 4 }),
  // ── What has been recovered ──────────────────────────────────────────────
  recoveredNgn: numeric("recovered_ngn", { precision: 14, scale: 2 }).default("0.00").notNull(),
  /**
   * Still owed, in naira. Maintained alongside `recoveredNgn` rather than derived on read
   * so the restriction check is one indexed predicate rather than an arithmetic scan.
   */
  outstandingNgn: numeric("outstanding_ngn", { precision: 14, scale: 2 }).notNull(),
  /** OUTSTANDING | SETTLED | WRITTEN_OFF */
  status: text("status").default("OUTSTANDING").notNull(),
  /** Set by an admin who forgives the debt. Requires a reason; never automatic. */
  writtenOffBy: text("written_off_by"),
  settledAt: timestamp("settled_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => ({
  /** One obligation per source event. The "exactly once" guarantee. */
  uniqueSource: uniqueIndex("card_obligations_source_idx").on(t.source, t.sourceRef),
  /** The restriction check and the recovery sweep: what does this user still owe? */
  byUserStatus: index("card_obligations_user_status_idx").on(t.userId, t.status),
}));
export type CardObligation = typeof cardObligations.$inferSelect;

/**
 * Every movement made against an obligation, so a debit can always answer "why".
 *
 * Separate from the obligation row because one debt can be recovered in several
 * instalments as money arrives, and "never debit a wallet without recording exactly why"
 * means each of those instalments needs its own auditable line — not a running total that
 * overwrites the previous answer.
 */
export const cardObligationRecoveries = pgTable("card_obligation_recoveries", {
  id: serial("id").primaryKey(),
  obligationId: integer("obligation_id").notNull(),
  userId: varchar("user_id").notNull(),
  /**
   * Which balance this instalment came from. `NGN_WALLET` is the only value today.
   *
   * Text rather than an enum because provenance is worth recording explicitly, and a second
   * funding source could be added without a migration — but there is deliberately no USD
   * source: PulsePay keeps USD on the card, inside the Cards section, and a card balance is
   * the provider's figure rather than a fund PulsePay can spend. See `cards/obligations.ts`.
   */
  source: text("source").notNull(),
  /** Naira taken in this instalment. */
  amountNgn: numeric("amount_ngn", { precision: 14, scale: 2 }).notNull(),
  /** The wallet ledger row this recovery wrote. The audit trail's other end. */
  transactionId: integer("transaction_id"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({
  byObligation: index("card_obligation_recoveries_obligation_idx").on(t.obligationId),
}));
export type CardObligationRecovery = typeof cardObligationRecoveries.$inferSelect;

// ── Pulse Vault (savings pots) ───────────────────────────────────────────────
export const vaultSavings = pgTable("vault_savings", {
  id: serial("id").primaryKey(),
  userId: varchar("user_id").notNull().references(() => users.id),
  walletId: integer("wallet_id").notNull().references(() => wallets.id),
  name: text("name").notNull(),
  targetAmount: numeric("target_amount", { precision: 10, scale: 2 }).notNull(),
  savedAmount: numeric("saved_amount", { precision: 10, scale: 2 }).default("0.00").notNull(),
  // A Vault pays no interest. This column is inert — nothing accrues or credits it anywhere in the
  // product — and defaults to zero. It defaulted to "7.00", which no customer was ever paid and which
  // the support assistant read and quoted as "7% a year". Kept only so old rows are not orphaned.
  interestRate: numeric("interest_rate", { precision: 5, scale: 2 }).default("0.00").notNull(),
  lockUntil: timestamp("lock_until"),
  isLocked: boolean("is_locked").default(false).notNull(),
  isBroken: boolean("is_broken").default(false).notNull(),    // withdrawn early
  isCompleted: boolean("is_completed").default(false).notNull(),
  createdAt: timestamp("created_at").defaultNow(),
});

/**
 * A vault withdrawal in flight — money that has left the vault and not yet reached the wallet.
 *
 * ## Why this table exists
 *
 * A vault withdrawal used to be instantaneous: the same transaction that broke the vault
 * credited the wallet. That is the fastest path and also the one with no defence — the first
 * the customer knows of it is the balance, by which point the money is spendable and gone.
 * There was nothing to cancel because there was no interval in which to cancel it.
 *
 * A payout row IS that interval. `available_at` is when the money may be credited;
 * until then the payout is `pending` and either the customer or support can call it
 * back, which restores the principal to the vault. The thirty-minute delay is not the
 * feature — the cancellable window is. See api-server/src/vault/payoutPolicy.ts.
 *
 * ## Why the amounts are stored rather than recomputed
 *
 * `gross_amount` is the principal as it stood when the vault was claimed, and it is the
 * ONLY surviving record of it: the claim zeroes `vault_savings.saved_amount`, so nothing
 * else in the database still knows what the vault held. The penalty and net are frozen
 * alongside it so that the figure the customer was quoted is the figure that settles,
 * even if the penalty rate changes during the hold.
 *
 * It is also what makes cancellation possible — restoring the vault means writing
 * `gross_amount` back into `saved_amount`. Lose this row and the principal is unrecoverable.
 */
export const vaultPayouts = pgTable("vault_payouts", {
  id: serial("id").primaryKey(),
  vaultId: integer("vault_id").notNull().references(() => vaultSavings.id),
  userId: varchar("user_id").notNull().references(() => users.id),
  walletId: integer("wallet_id").notNull().references(() => wallets.id),
  /** Vault name at request time, so an email or statement reads correctly later. */
  vaultName: text("vault_name"),
  /** The principal taken out of the vault. The only record of it — see above. */
  grossAmount: numeric("gross_amount", { precision: 12, scale: 2 }).notNull(),
  /** Early-break fee, frozen at the quote. Zero for a matured or flexible vault. */
  penaltyAmount: numeric("penalty_amount", { precision: 12, scale: 2 }).default("0.00").notNull(),
  /** gross − penalty. What actually lands. Stored so the quote cannot drift. */
  netAmount: numeric("net_amount", { precision: 12, scale: 2 }).notNull(),
  /** pending | credited | cancelled | failed. Text, per the no-pgEnum convention. */
  status: text("status").default("pending").notNull(),
  requestedAt: timestamp("requested_at").defaultNow().notNull(),
  /** When the hold expires and settlement may credit. Cancellable strictly before this. */
  availableAt: timestamp("available_at").notNull(),
  creditedAt: timestamp("credited_at"),
  cancelledAt: timestamp("cancelled_at"),
  /** 'customer' or 'admin:<id>' — who called it back. Needed for a dispute. */
  cancelledBy: text("cancelled_by"),
  /** Why settlement gave up, on the rows an operator has to look at. */
  failureReason: text("failure_reason"),
  /** The gross-credit ledger row, written at settlement. The audit trail's other end. */
  transactionId: integer("transaction_id"),
}, (t) => ({
  /** The settlement queue. Partial in the migration; drizzle cannot express that. */
  dueQueue: index("vault_payouts_due_idx").on(t.status, t.availableAt),
  /** The customer's "arriving soon" list. */
  byUser: index("vault_payouts_user_idx").on(t.userId, t.requestedAt),
}));
export type VaultPayout = typeof vaultPayouts.$inferSelect;

// ── Vault Auto-Fund ──────────────────────────────────────────────────────────
//
// Recurring wallet → vault funding, on a cadence the customer sets. A BUDGETING tool: it moves the
// customer's own money between two places they already own, so it is not a savings product, pays
// nothing, and promises nothing. `interestRate` on `vault_savings` is not touched by any of this.
//
// ## Two tables, and why the second one is not optional
//
// The schedule is the customer's intent, and it changes: they pause it, edit the amount, cancel the
// vault. The occurrence is what actually happened on one date, and it must never change — an
// occurrence row is the audit trail for a debit, so editing a schedule cannot be allowed to rewrite
// what already moved. Keeping both means "what is meant to happen" and "what did happen" are
// separate records, which is the only way an edit is safe.
//
// It is also where the idempotency lives. `UNIQUE (schedule_id, occurrence_key)` is the constraint
// that makes a scheduled occurrence executable exactly once — across a worker retry, a crash between
// the debit and the bookkeeping, two replicas racing, or an operator running the sweep by hand.
// The engine INSERTs the occurrence in the same transaction as the money, so the database refuses
// the second attempt rather than the code remembering to.
export const vaultAutoFundSchedules = pgTable("vault_auto_fund_schedules", {
  id: serial("id").primaryKey(),
  vaultId: integer("vault_id").notNull().references(() => vaultSavings.id),
  userId: varchar("user_id").notNull().references(() => users.id),
  /** The wallet debited. Frozen at creation so a later default-wallet change cannot redirect it. */
  walletId: integer("wallet_id").notNull().references(() => wallets.id),
  /**
   * The fixed amount, in KOBO.
   *
   * An integer, deliberately, and the one place this feature departs from its neighbours:
   * `vault_savings.saved_amount` and `vault_payouts.gross_amount` are `numeric(_, 2)` naira. Those
   * are existing columns with existing data and existing readers, and converting them is a separate
   * migration with a real blast radius.
   *
   * This column is new, so it gets the safer representation. A repeating amount is multiplied by
   * every occurrence for the life of the schedule, and a fractional kobo that rounds the wrong way
   * once a week compounds into a drift nobody can reconcile. `money.ts` already owns the
   * conversion (`toKobo` / `koboToNumber`), so naira is derived at the debit boundary and never
   * stored twice.
   */
  amountKobo: integer("amount_kobo").notNull(),
  /** daily | weekly | monthly. Text, per the no-pgEnum convention. */
  frequency: text("frequency").notNull(),
  /**
   * Which day the cadence lands on. NULL for daily.
   *
   * Weekly: ISO day-of-week, 1 = Monday … 7 = Sunday.
   * Monthly: 1–28 only. 29, 30 and 31 do not exist in every month, and the three ways to paper over
   * that (skip the month, clamp to the last day, roll into the next) are all surprising for a debit.
   * Capped in the DB as well as in the validator, because a schedule created by a future admin tool
   * or a fixture would otherwise bypass the check and silently stop firing in February.
   */
  executionDay: integer("execution_day"),
  /**
   * Time of day, in Africa/Lagos — the customer's clock, not the server's.
   *
   * Stored as an offset-free hour and minute rather than a timestamp because the intent is "09:00
   * every Monday", which is a wall-clock fact that outlives any single occurrence. `nextRunAt` below
   * is the resolved UTC instant. See `autoFundPolicy.ts` for why a fixed +01:00 is correct for
   * Lagos and would be a bug in a DST zone.
   */
  executionHour: integer("execution_hour").notNull(),
  executionMinute: integer("execution_minute").default(0).notNull(),
  /** No occurrence is generated before this instant. */
  startDate: timestamp("start_date").notNull(),
  /** Optional. Inclusive of the day, exclusive of anything after it. NULL = runs until stopped. */
  endDate: timestamp("end_date"),
  /**
   * active | paused | cancelled.
   *
   * `cancelled` is terminal and is what a cancelled VAULT forces. `paused` is the customer's
   * reversible choice. Both stop the worker, and the worker re-reads this inside the money
   * transaction — a status checked only at claim time is a status that can go stale mid-flight.
   */
  status: text("status").default("active").notNull(),
  /**
   * The resolved UTC instant of the next occurrence. THE claim column.
   *
   * Advanced only after an occurrence has been recorded, in the same transaction, so a crash
   * between the two cannot skip a date or repeat one.
   */
  nextRunAt: timestamp("next_run_at").notNull(),
  lastRunAt: timestamp("last_run_at"),
  /** Why it was cancelled, when the customer did not do it themselves (e.g. the vault closed). */
  cancelledReason: text("cancelled_reason"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => ({
  /** The worker's queue: due, active, oldest first. Partial in the migration. */
  dueQueue: index("vault_autofund_due_idx").on(t.status, t.nextRunAt),
  /** "Does this vault have a schedule" — the read on the vault screen and on cancellation. */
  byVault: index("vault_autofund_vault_idx").on(t.vaultId),
  byUser: index("vault_autofund_user_idx").on(t.userId),
  /**
   * One active-or-paused schedule per vault. Enforced in the migration as a PARTIAL unique index
   * (drizzle cannot express the predicate), so cancelled rows accumulate as history without
   * blocking a new schedule. Two live schedules on one vault would double the debit and neither
   * would look wrong on its own.
   */
  amountPositive: check("vault_autofund_amount_positive", sql`${t.amountKobo} > 0`),
  frequencyKnown: check(
    "vault_autofund_frequency_known",
    sql`${t.frequency} IN ('daily', 'weekly', 'monthly')`,
  ),
  statusKnown: check(
    "vault_autofund_status_known",
    sql`${t.status} IN ('active', 'paused', 'cancelled')`,
  ),
  /** Days 1–28 for monthly, 1–7 for weekly, NULL for daily — see `executionDay`. */
  dayInRange: check(
    "vault_autofund_day_in_range",
    sql`(${t.frequency} = 'daily' AND ${t.executionDay} IS NULL)
        OR (${t.frequency} = 'weekly' AND ${t.executionDay} BETWEEN 1 AND 7)
        OR (${t.frequency} = 'monthly' AND ${t.executionDay} BETWEEN 1 AND 28)`,
  ),
  timeInRange: check(
    "vault_autofund_time_in_range",
    sql`${t.executionHour} BETWEEN 0 AND 23 AND ${t.executionMinute} BETWEEN 0 AND 59`,
  ),
}));
export type VaultAutoFundSchedule = typeof vaultAutoFundSchedules.$inferSelect;

/**
 * One attempt at one scheduled date. Immutable once written.
 *
 * Rows are inserted for outcomes that moved nothing as well as for the ones that did —
 * `insufficient_funds` is a record the customer is shown and the reason the occurrence is not
 * retried later at a different balance. Without it, a missed occurrence is indistinguishable from
 * one that never came due.
 */
export const vaultAutoFundOccurrences = pgTable("vault_auto_fund_occurrences", {
  id: serial("id").primaryKey(),
  scheduleId: integer("schedule_id").notNull().references(() => vaultAutoFundSchedules.id),
  /** Denormalised, so an occurrence still reads correctly after a schedule is edited. */
  vaultId: integer("vault_id").notNull(),
  userId: varchar("user_id").notNull().references(() => users.id),
  walletId: integer("wallet_id").notNull(),
  /**
   * The deterministic identity of this occurrence — `YYYYMMDDTHHmm` of `scheduledFor` in UTC.
   *
   * Derived from the schedule and the clock, never from a random value or a counter, which is what
   * makes it recomputable by a retry that has lost its memory. Paired with `schedule_id` in a UNIQUE
   * constraint; that constraint IS the once-only guarantee.
   */
  occurrenceKey: text("occurrence_key").notNull(),
  /** The instant this occurrence was FOR, not when it ran. They differ after an outage. */
  scheduledFor: timestamp("scheduled_for").notNull(),
  /** The amount attempted, frozen here so a later edit to the schedule cannot rewrite history. */
  amountKobo: integer("amount_kobo").notNull(),
  /** funded | insufficient_funds | skipped */
  status: text("status").notNull(),
  /** For `skipped`: vault_cancelled | vault_completed | schedule_inactive | past_end_date. */
  skipReason: text("skip_reason"),
  /** The wallet-debit ledger row. The other end of the audit trail. NULL unless funded. */
  transactionId: integer("transaction_id"),
  /**
   * The deterministic ledger reference, `VAULT-AF-<scheduleId>-<occurrenceKey>`.
   *
   * Also written to `transactions.gateway_transaction_reference` and covered there by a partial
   * unique index. Belt and braces, per the bill-refund convention: this table stops a second
   * occurrence row, and that index stops a second ledger row even if this table were bypassed.
   */
  reference: text("reference").notNull(),
  /** What the balance actually was when there was not enough. The evidence behind the notice. */
  walletBalanceKobo: integer("wallet_balance_kobo"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({
  /**
   * THE once-only constraint. Named explicitly because the engine relies on catching its violation
   * to recognise "another worker already did this occurrence".
   */
  onceOnly: uniqueIndex("vault_autofund_occurrence_once").on(t.scheduleId, t.occurrenceKey),
  /** The customer's history for one vault, newest first. */
  byVault: index("vault_autofund_occ_vault_idx").on(t.vaultId, t.scheduledFor),
  bySchedule: index("vault_autofund_occ_schedule_idx").on(t.scheduleId, t.scheduledFor),
  statusKnown: check(
    "vault_autofund_occ_status_known",
    sql`${t.status} IN ('funded', 'insufficient_funds', 'skipped')`,
  ),
  /** A funded occurrence without a ledger row is money that moved with no audit trail. */
  fundedHasLedger: check(
    "vault_autofund_occ_funded_has_ledger",
    sql`${t.status} <> 'funded' OR ${t.transactionId} IS NOT NULL`,
  ),
}));
export type VaultAutoFundOccurrence = typeof vaultAutoFundOccurrences.$inferSelect;

/**
 * Every configuration an Auto Fund schedule has ever had. Append-only.
 *
 * ## Why this table exists
 *
 * `vault_auto_fund_schedules` holds ONE row per schedule and the edit path was `UPDATE ... SET
 * amount_kobo = ..., frequency = ...`. So the moment a customer changed ₦5,000 every Friday to
 * ₦10,000 every Monday, the Friday arrangement stopped existing anywhere in the database.
 *
 * That was unanswerable in the only way that matters: "what was my Auto Fund before?" could be
 * answered only by inferring a cadence from past occurrence rows — and an inference is exactly
 * what must not happen to a figure about somebody's money. Occurrences also cannot distinguish a
 * setting that was changed from one that simply did not fire, and they carry no record at all of
 * a schedule edited before its first run.
 *
 * ## Why versions rather than an edit log
 *
 * A row here is a complete, self-contained statement of what the configuration WAS between
 * `effective_from` and `effective_to`, not a diff. Two reasons. A diff log has to be replayed from
 * the beginning to answer "what was it in March", and a replay that loses one row silently
 * produces a confident wrong answer. And a complete version can be read straight into the same
 * shape the current configuration uses, so the code that describes "₦10,000 every Monday" is the
 * same code for both and the two cannot drift in how they are phrased.
 *
 * `effective_to IS NULL` marks the version in force now, and a partial unique index enforces that
 * there is at most one of those per schedule — the invariant that makes "the current version" a
 * lookup rather than a sort.
 *
 * ## Why the schedule row is still the source of truth for what runs
 *
 * The worker claims work from `vault_auto_fund_schedules.next_run_at`, and that does not change.
 * This table is the HISTORY; the schedule row is the LIVE configuration. Writing the version in
 * the same transaction as the schedule change is what keeps them honest, so there is no window in
 * which the two disagree.
 */
export const vaultAutoFundConfigVersions = pgTable("vault_auto_fund_config_versions", {
  id: serial("id").primaryKey(),
  scheduleId: integer("schedule_id").notNull().references(() => vaultAutoFundSchedules.id),
  /** Denormalised so a version still reads correctly if the vault is later closed. */
  vaultId: integer("vault_id").notNull(),
  userId: varchar("user_id").notNull().references(() => users.id),
  walletId: integer("wallet_id").notNull(),

  /* ── The configuration as it stood, in full ──────────────────────────────── */
  amountKobo: integer("amount_kobo").notNull(),
  frequency: text("frequency").notNull(),
  executionDay: integer("execution_day"),
  executionHour: integer("execution_hour").notNull(),
  executionMinute: integer("execution_minute").notNull().default(0),
  startDate: timestamp("start_date").notNull(),
  endDate: timestamp("end_date"),
  /** active | paused | cancelled, as at this version. */
  status: text("status").notNull(),

  /* ── When this version was the truth ─────────────────────────────────────── */
  effectiveFrom: timestamp("effective_from").notNull().defaultNow(),
  /** NULL means in force. Set at the instant the next version takes over. */
  effectiveTo: timestamp("effective_to"),

  /* ── Why it changed, and who changed it ──────────────────────────────────── */
  /**
   * created | amount_changed | cadence_changed | schedule_changed | end_date_changed
   * | paused | resumed | cancelled.
   *
   * Recorded rather than derived by comparing against the previous row: "paused" and "resumed"
   * do not show up as a field difference at all, and a reason computed later cannot know whether
   * a same-value write was a no-op or a deliberate reaffirmation.
   */
  changeReason: text("change_reason").notNull(),
  /**
   * `customer`, `customer:fin`, `admin:<id>` or `system:<what>`.
   *
   * `customer:fin` exists so a configuration a customer confirmed inside Fin is
   * distinguishable from one they set on the Vault screen. If a customer later disputes a
   * schedule, the first question is where it came from, and an audit trail that cannot answer
   * that is not much of an audit trail.
   */
  changedBy: text("changed_by").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({
  /** "What was this schedule before" — the whole point, newest first. */
  bySchedule: index("vault_autofund_cfg_schedule_idx").on(t.scheduleId, t.effectiveFrom),
  byUser: index("vault_autofund_cfg_user_idx").on(t.userId, t.effectiveFrom),
  byVault: index("vault_autofund_cfg_vault_idx").on(t.vaultId, t.effectiveFrom),
  amountPositive: check("vault_autofund_cfg_amount_positive", sql`${t.amountKobo} > 0`),
  frequencyKnown: check(
    "vault_autofund_cfg_frequency_known",
    sql`${t.frequency} IN ('daily', 'weekly', 'monthly')`,
  ),
  statusKnown: check(
    "vault_autofund_cfg_status_known",
    sql`${t.status} IN ('active', 'paused', 'cancelled')`,
  ),
  /** A version cannot end before it began. */
  intervalSane: check(
    "vault_autofund_cfg_interval_sane",
    sql`${t.effectiveTo} IS NULL OR ${t.effectiveTo} >= ${t.effectiveFrom}`,
  ),
}));
export type VaultAutoFundConfigVersion = typeof vaultAutoFundConfigVersions.$inferSelect;

// ── Platform Revenue (internal tracking) ────────────────────────────────────
export const platformRevenue = pgTable("platform_revenue", {
  id: serial("id").primaryKey(),
  type: text("type").notNull(), // transfer_margin | fx_spread | vtu_margin | vault_break_penalty
  // Gross fee charged to the user (revenue before provider cost).
  amount: numeric("amount", { precision: 10, scale: 2 }).notNull(),
  // What the provider (e.g. 9PSB) charges US to execute this operation.
  // Nullable: rows written before this column existed, and revenue types that
  // carry no provider cost, legitimately have no wholesale cost.
  wholesaleCost: numeric("wholesale_cost", { precision: 10, scale: 2 }),
  // amount − wholesaleCost. Stored (not derived on read) so historical margin
  // survives future changes to the provider rate card. MAY BE NEGATIVE when a
  // zero-fee/token transfer still incurs a provider cost — that is a real loss
  // and must stay visible rather than being rounded up to zero.
  netMargin: numeric("net_margin", { precision: 10, scale: 2 }),
  referenceId: text("reference_id"),
  description: text("description"),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => ({
  /** Revenue reporting, and the per-day loop in the admin analytics view. */
  typeAge: index("platform_revenue_type_created_idx").on(t.type, t.createdAt),
}));

// ── Live Chat ────────────────────────────────────────────────────────────────
export const chatRooms = pgTable("chat_rooms", {
  id: serial("id").primaryKey(),
  userId: varchar("user_id").notNull().references(() => users.id),
  status: text("status").default("open").notNull(),
  mode: text("mode").default("ai").notNull(), // 'ai' | 'human'
  title: text("title"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const chatMessages = pgTable("chat_messages", {
  id: serial("id").primaryKey(),
  roomId: integer("room_id").notNull().references(() => chatRooms.id),
  senderId: varchar("sender_id").notNull(),
  senderName: text("sender_name").notNull(),
  isAdmin: boolean("is_admin").default(false).notNull(),
  message: text("message").notNull(),
  isRead: boolean("is_read").default(false).notNull(),
  createdAt: timestamp("created_at").defaultNow(),
});

// ── Password Reset Tokens ─────────────────────────────────────────────────────
export const passwordResetTokens = pgTable("password_reset_tokens", {
  id: serial("id").primaryKey(),
  userId: varchar("user_id").notNull().references(() => users.id),
  token: varchar("token", { length: 128 }).notNull().unique(),
  expiresAt: timestamp("expires_at").notNull(),
  used: boolean("used").default(false).notNull(),
  createdAt: timestamp("created_at").defaultNow(),
});

// ── Support Messages ──────────────────────────────────────────────────────────
export const supportMessages = pgTable("support_messages", {
  id: serial("id").primaryKey(),
  userId: text("user_id").references(() => users.id),
  name: text("name").notNull(),
  email: text("email").notNull(),
  phone: text("phone"),
  subject: text("subject").notNull(),
  message: text("message").notNull(),
  status: text("status").default("open").notNull(),
  resolvedAt: timestamp("resolved_at"),
  createdAt: timestamp("created_at").defaultNow(),
});

// ── Bank Controls (dynamic kill-switches and config) ─────────────────────────
export const bankControls = pgTable("bank_controls", {
  id: serial("id").primaryKey(),
  key: text("key").notNull().unique(),
  value: text("value").notNull(),
  description: text("description"),
  updatedAt: timestamp("updated_at").defaultNow(),
  updatedBy: text("updated_by"),
});

// ── App Banners (marketing banners shown in user app) ─────────────────────────
export const appBanners = pgTable("app_banners", {
  id: serial("id").primaryKey(),
  title: text("title").notNull(),
  message: text("message").notNull(),
  bgColor: text("bg_color").default("#6366f1").notNull(),
  textColor: text("text_color").default("#ffffff").notNull(),
  imageUrl: text("image_url"),
  ctaText: text("cta_text"),
  ctaUrl: text("cta_url"),
  /**
   * How the banner's tap is resolved: `none` | `screen` | `url`.
   *
   * Defaults to `url`, NOT `none`, and that choice is about the rows that already exist. Every
   * banner created before this column was a free-text `cta_url` opened with `Linking.openURL`, so
   * `url` is what they are — defaulting to `none` would have silently made every live banner
   * unclickable. A banner with no `cta_url` renders no button either way, so the default is
   * harmless for the rows that never had one.
   */
  ctaType: text("cta_type").default("url").notNull(),
  /**
   * A stable destination id from `api-server/src/bannerDestinations.ts` when `cta_type = 'screen'`.
   *
   * Deliberately an ID and not a route. Routes are an implementation detail of the mobile app and
   * move when screens are reorganised; a banner created in March has to still work in November.
   * The mobile registry maps id → route, and a parity test keeps the two sides carrying the same
   * ids so a destination can never point at a screen that does not exist.
   */
  ctaDestination: text("cta_destination"),
  /**
   * Which surface this banner appears on. `home` | `support`.
   *
   * Added so the Support Centre's notice area is admin-managed content rather
   * than a card hardcoded in the app — an operator can post a security tip, an
   * incident notice or a scheduled-maintenance warning without a store release,
   * which is the entire point of putting it there.
   *
   * Defaults to `home` so every banner that existed before this column keeps
   * appearing exactly where it did. A nullable column with no default would have
   * silently removed all of them from the dashboard.
   *
   * Deliberately NOT a separate table: `app_banners` already has the admin UI,
   * the audit logging, the activate-one semantics, the cached public route and a
   * client that renders nothing when there is nothing to show. A second table
   * would mean reimplementing all five.
   */
  placement: text("placement").default("home").notNull(),
  isActive: boolean("is_active").default(false).notNull(),
  createdAt: timestamp("created_at").defaultNow(),
  createdBy: text("created_by"),
});

// ── Card Transactions Ledger ──────────────────────────────────────────────────
export const cardTransactions = pgTable("card_transactions", {
  id: serial("id").primaryKey(),
  cardId: text("card_id").notNull().references(() => virtualCards.cardId),
  userId: varchar("user_id").notNull().references(() => users.id),
  amount: numeric("amount", { precision: 10, scale: 4 }).notNull(),
  currency: text("currency").notNull(), // USD | NGN
  type: text("type").notNull(), // DEBIT | CREDIT | FEE | REVERSAL
  status: text("status").default("SUCCESS").notNull(), // SUCCESS | FAILED | PENDING
  description: text("description"),
  /** Legacy untyped provider identifier. Retained for audit/history compatibility. */
  providerRef: text("provider_ref"),
  /** Issuer namespace for exact transaction identity, e.g. "swerv". */
  providerName: text("provider_name"),
  /** Provider transaction-id namespace; never conflated with providerReference. */
  providerTransactionId: text("provider_transaction_id"),
  /** Provider reference namespace; never conflated with providerTransactionId. */
  providerReference: text("provider_reference"),
  /** Scoped event kind used by the partial funding-only identity constraints. */
  providerEventType: text("provider_event_type"),

  /*
   * ── THE MERCHANT, AS THE PROVIDER STATED IT ─────────────────────────────────
   *
   * These are recorded because they were being thrown away. Swerv sends seven
   * structured merchant fields on every `card.transaction`; the write site used
   * exactly one of them and flattened it into `description` as
   * `"NETFLIX.COM (subscription)"`. So the app had a packed acquirer string and
   * nothing else to show a customer, which is the complaint these columns answer.
   *
   * `merchantName` is the provider's own value, stored VERBATIM and never
   * cleaned. It is the evidentiary record — what a customer disputes a charge
   * against, and what an operator needs when the pretty name is wrong. The
   * cleaned, display version lives on `card_merchants`, keyed by `merchantKey`,
   * so correcting a label fixes every past transaction at once instead of
   * needing a backfill.
   *
   * All nullable: rows written before this existed have none of it, and an issuer
   * that sends no merchant data must still be able to record a transaction.
   * Readers must treat null as "unknown" and fall back to `description`.
   */
  merchantName: text("merchant_name"),
  /**
   * Normalised join key into `card_merchants`, derived from the descriptor.
   *
   * Not a foreign key. A transaction is a fact that happened; it must be
   * insertable whether or not the brand row exists yet, and resolution runs
   * afterwards on its own schedule. A FK here would make a webhook fail because
   * a logo lookup had not happened.
   */
  merchantKey: text("merchant_key"),
  /** Merchant Category Code, e.g. "5815" for digital goods. Useful for grouping. */
  merchantMcc: text("merchant_mcc"),
  /** The acquirer's merchant id. The stable identity behind a changing descriptor. */
  merchantMid: text("merchant_mid"),
  merchantCity: text("merchant_city"),
  merchantCountry: text("merchant_country"),

  /*
   * RECURRENCE — is this charge part of a subscription?
   *
   * `providerCategory` is Swerv's `data.category`, verbatim. It carries values like
   * "subscription" and was previously glued onto `description` to produce
   * "NETFLIX.COM (subscription)" and stored nowhere else — so the only signal the provider
   * gives about recurrence lived inside a display string, reachable only by a LIKE.
   *
   * `isRecurring` is the derived verdict and `recurringReason` records WHICH signal
   * produced it (see cards/recurringCharge.ts). The reason is stored rather than
   * re-derived because a boolean on its own is unauditable: when a customer disputes a
   * charge being listed as a subscription, support needs to know why, and re-running
   * today's rules over a historic row answers a different question.
   *
   * One PulsePay-originated value also lives here: `CARD_REFUND`, written by
   * `cards/cardRefund.ts` for a credit it put back onto the card. That credit reaches the issuer
   * through the funding channel, so `providerEventType` is `'FUNDING'` — which the partial identity
   * index and the funding webhook's dedupe are both keyed by, and which therefore must not be
   * narrowed. This column carries WHAT THE OPERATION WAS, and `cards/transactionActivity.ts` reads
   * it so a refund is never shown to the customer as a top-up they funded.
   */
  providerCategory: text("provider_category"),
  isRecurring: boolean("is_recurring").default(false).notNull(),
  recurringReason: text("recurring_reason"),

  /*
   * FX SNAPSHOT — the rate this conversion actually happened at.
   *
   * Stored on the row rather than derived at read time. Without it, every past
   * conversion silently re-prices itself in the admin ledger the moment the
   * operator changes the rate, so the FX revenue figure cannot be reconciled
   * against anything and a reversal hands back a different amount of naira than
   * the customer originally paid.
   *
   * Nullable because rows written before this existed have no snapshot. Readers
   * must treat null as "unknown", never as zero — see the reversal route, which
   * falls back to the current wholesale rate only when the snapshot is absent.
   *
   * `amount` above is the USD credited; `sourceAmountNgn` is what the customer
   * paid. Both are needed: the pair is the conversion, and neither can be
   * recomputed from the other once the rate moves.
   */
  sourceAmountNgn: numeric("source_amount_ngn", { precision: 14, scale: 2 }),
  /** The effective customer rate: baseRate × (1 + markupRate). */
  fxRate: numeric("fx_rate", { precision: 14, scale: 4 }),
  /** The wholesale rate, for margin reconciliation and reversals. */
  fxBaseRate: numeric("fx_base_rate", { precision: 14, scale: 4 }),
  /** The spread as a fraction at the time, e.g. 0.015000. */
  fxMarkupRate: numeric("fx_markup_rate", { precision: 10, scale: 6 }),
  /** Our margin on this conversion, in naira. */
  fxSpreadNgn: numeric("fx_spread_ngn", { precision: 14, scale: 2 }),
  /** When the issuer first reported this funding as successfully settled. */
  fundingSettledAt: timestamp("funding_settled_at"),
  /**
   * Exactly-once claim for the successful card-balance mutation. It is set in the same database
   * transaction as the balance update; observing PENDING/UNKNOWN never consumes this claim.
   */
  fundingBalanceAppliedAt: timestamp("funding_balance_applied_at"),
  /**
   * Exactly-once claim for removing a previously applied funding after an issuer reversal.
   * Set in the same transaction as either the authoritative snapshot or relative subtraction.
   */
  fundingBalanceReversedAt: timestamp("funding_balance_reversed_at"),
  createdAt: timestamp("created_at").defaultNow(),
  /**
   * The atomic claim for the admin reversal route.
   *
   * Set exactly once, inside the same transaction as the wallet credit, by a
   * conditional UPDATE guarded on this column being NULL — so two concurrent
   * reversal attempts for the same transaction cannot both succeed. See
   * migrate_card_fx.ts for why this exists.
   */
  reversedAt: timestamp("reversed_at"),
  /** Admin user id who performed the reversal, for the audit trail. */
  reversedBy: text("reversed_by"),
}, (table) => [
  /*
   * Provider transaction id is the sole issuer-confirmed funding identity. The expression's
   * provider_ref arm is narrowly limited to old synchronous-route rows: those rows predate the
   * typed columns but prove that provider_ref is transaction.id by carrying route-owned source/FX
   * evidence. Untyped webhook references and typed providerReference values never participate.
   *
   * Deployment builds this index CONCURRENTLY; application startup only verifies that the exact
   * valid/ready unique index is present.
   */
  uniqueIndex("card_transactions_funding_provider_txn_idx")
    .on(table.cardId, sql`COALESCE(${table.providerTransactionId}, ${table.providerRef})`)
    .where(sql`
      (${table.providerEventType} = 'FUNDING' AND ${table.providerTransactionId} IS NOT NULL)
      OR (
        ${table.providerEventType} IS NULL
        AND ${table.providerName} IS NULL
        AND ${table.providerTransactionId} IS NULL
        AND ${table.providerRef} IS NOT NULL
        AND (
          ${table.sourceAmountNgn} IS NOT NULL
          OR ${table.description} LIKE 'Refund of tx #% to card:%'
        )
        AND ${table.type} = 'CREDIT'
      )
    `),
]);

// ── Card Chargeback Disputes ──────────────────────────────────────────────────
// PCI DSS: disputes are looked up by txId / userId / RRN — never by raw card number
export const cardChargebacks = pgTable("card_chargebacks", {
  id: serial("id").primaryKey(),
  userId: varchar("user_id").notNull().references(() => users.id),
  cardId: text("card_id").notNull(),
  txId: integer("tx_id").references(() => cardTransactions.id),
  adminId: text("admin_id").notNull(),
  adminEmail: text("admin_email"),
  rrn: text("rrn"),           // Retrieval Reference Number from aggregator
  providerRef: text("provider_ref"), // Aggregator reference ID
  reason: text("reason").notNull(),
  status: text("status").default("OPEN").notNull(), // OPEN | INVESTIGATING | RESOLVED | REJECTED
  notes: text("notes"),
  resolvedAt: timestamp("resolved_at"),
  createdAt: timestamp("created_at").defaultNow(),
});

// ── Card Settings (admin-controlled FX and fees) ───────────────────────────
export const cardSettings = pgTable("card_settings", {
  id: serial("id").primaryKey(),
  key: text("key").notNull().unique(),
  value: text("value").notNull(),
  description: text("description"),
  updatedAt: timestamp("updated_at").defaultNow(),
  updatedBy: text("updated_by"),
});

// ── Admin Audit Trails ────────────────────────────────────────────────────────
export const adminAuditTrails = pgTable("admin_audit_trails", {
  id: serial("id").primaryKey(),
  adminId: text("admin_id").notNull(),
  adminStaffId: text("admin_staff_id"),
  adminName: text("admin_name"),
  adminEmail: text("admin_email"),
  action: text("action").notNull(),
  targetType: text("target_type"),
  targetId: text("target_id"),
  details: text("details"),
  ipAddress: text("ip_address"),
  createdAt: timestamp("created_at").defaultNow(),
});

// ── Relations ─────────────────────────────────────────────────────────────────
export const walletsRelations = relations(wallets, ({ one, many }) => ({
  user: one(users, { fields: [wallets.userId], references: [users.id] }),
  outgoingTransactions: many(transactions, { relationName: "fromWallet" }),
  incomingTransactions: many(transactions, { relationName: "toWallet" }),
  subscriptions: many(subscriptions),
}));

export const transactionsRelations = relations(transactions, ({ one }) => ({
  fromWallet: one(wallets, { fields: [transactions.fromWalletId], references: [wallets.id], relationName: "fromWallet" }),
  toWallet: one(wallets, { fields: [transactions.toWalletId], references: [wallets.id], relationName: "toWallet" }),
}));

export const subscriptionsRelations = relations(subscriptions, ({ one }) => ({
  wallet: one(wallets, { fields: [subscriptions.walletId], references: [wallets.id] }),
}));

// ── Insert Schemas ─────────────────────────────────────────────────────────────
export const insertWalletSchema = createInsertSchema(wallets).omit({ id: true });
export const insertTransactionSchema = createInsertSchema(transactions).omit({ id: true, createdAt: true });
export const insertSubscriptionSchema = createInsertSchema(subscriptions, {
  nextPaymentDate: z.string().or(z.date()),
}).omit({ id: true, createdAt: true });

export const insertSupportMessageSchema = createInsertSchema(supportMessages)
  .omit({ id: true, createdAt: true, status: true, resolvedAt: true })
  .extend({
    userId: z.string().nullable().optional(),
    name: z.string().min(1, "Name is required"),
    email: z.string().email("Valid email required"),
    phone: z.string().optional(),
    subject: z.string().min(1, "Subject is required"),
    message: z.string().min(1, "Message is required"),
  });

export const insertVaultSchema = createInsertSchema(vaultSavings).omit({ id: true, createdAt: true });

// ── Insert schemas for new tables ─────────────────────────────────────────────
export const insertBankControlSchema = createInsertSchema(bankControls).omit({ id: true, updatedAt: true });
export const insertAppBannerSchema = createInsertSchema(appBanners).omit({ id: true, createdAt: true });
export const insertAuditTrailSchema = createInsertSchema(adminAuditTrails).omit({ id: true, createdAt: true });

// ── Webhook Processing Queue (high-availability failsafe) ────────────────────
// Webhook handlers store the raw payload here instantly, return 200 OK,
// then background worker processes each item asynchronously with retries.
export const webhookQueue = pgTable("webhook_queue", {
  id: serial("id").primaryKey(),
  provider: text("provider").notNull(),
  payload: text("payload").notNull(),     // raw JSON body
  headers: text("headers"),              // JSON-serialised request headers
  status: text("status").default("pending").notNull(), // pending | processing | done | failed
  attempts: integer("attempts").default(0).notNull(),
  lastError: text("last_error"),
  processedAt: timestamp("processed_at"),
  createdAt: timestamp("created_at").defaultNow(),
});
export type WebhookQueueItem = typeof webhookQueue.$inferSelect;

// ── Daily Reconciliation Reports ──────────────────────────────────────────────
// Generated every night at 23:59 by comparing gateway webhook_logs vs
// wallet transactions to surface any ledger discrepancies.
export const reconciliationReports = pgTable("reconciliation_reports", {
  id: serial("id").primaryKey(),
  runDate: timestamp("run_date").defaultNow().notNull(),
  /**
   * The BUSINESS day this report covers, as a calendar date in Africa/Lagos.
   *
   * A `date` rather than a timestamp precisely because it carries no timezone and therefore cannot be
   * misread. `period_start`/`period_end` are UTC instants — correct for querying, but ambiguous as a
   * label: 2026-09-27T23:00:00Z is the *start* of the 28th in Lagos, and an operator reading that column
   * would file it under the 27th. This is the answer to "which day is this", and it is what uniqueness
   * is enforced on.
   *
   * Nullable because the error path writes a row with no period at all. Rows predating the timezone
   * cutover carry the UTC day they actually covered, not a retrospectively relabelled Lagos day — they
   * reported on a UTC day and rewriting the label would misstate what was measured.
   */
  reportingDay: date("reporting_day"),
  /**
   * Set when a report has been replaced by another for the same business day. NULL means current.
   *
   * Exists so "one report per business day" can be a database constraint without deleting history. A
   * duplicate is evidence of how it arose; dropping the row would destroy the audit trail for a
   * compliance record, which is the one kind of row that should never quietly disappear.
   */
  supersededAt: timestamp("superseded_at"),
  /** Inclusive UTC instant the business day starts. For Lagos, 23:00 on the previous UTC date. */
  periodStart: timestamp("period_start"),
  /** Inclusive UTC instant the business day ends, at millisecond resolution. */
  periodEnd: timestamp("period_end"),
  totalWebhookEvents: integer("total_webhook_events").default(0).notNull(),
  totalDbTransactions: integer("total_db_transactions").default(0).notNull(),
  matchedCount: integer("matched_count").default(0).notNull(),
  discrepancyCount: integer("discrepancy_count").default(0).notNull(),
  totalInflowWebhook: numeric("total_inflow_webhook", { precision: 14, scale: 2 }).default("0"),
  totalInflowWallet: numeric("total_inflow_wallet", { precision: 14, scale: 2 }).default("0"),
  discrepancyAmountNgn: numeric("discrepancy_amount_ngn", { precision: 14, scale: 2 }).default("0"),
  status: text("status").default("ok").notNull(), // ok | discrepancy | error
  discrepancyDetails: text("discrepancy_details"), // JSON array of mismatch objects
  notes: text("notes"),
}, (t) => ({
  /**
   * One live report per business day.
   *
   * Partial on two counts. `reporting_day IS NOT NULL` lets the error path keep writing rows that have
   * no period — several failures in a day are several facts, not a conflict. `superseded_at IS NULL`
   * lets a replaced report stay in the table as history while only the current one occupies the day.
   *
   * There was no uniqueness here at all, which is how two identical reports for 2026-09-27 came to
   * exist: the close ran at its anchor on the 27th, and a later catch-up pass — finding no recorded
   * history for a newly-named job — reported the same day again.
   */
  uniqueReportingDay: uniqueIndex("reconciliation_reports_reporting_day_key")
    .on(t.reportingDay)
    .where(sql`reporting_day IS NOT NULL AND superseded_at IS NULL`),
}));
export type ReconciliationReport = typeof reconciliationReports.$inferSelect;

// ── Webhook Idempotency Log ───────────────────────────────────────────────────
// Tracks every inbound webhook event that was successfully processed.
// The UNIQUE constraint on (provider, event_ref) acts as a DB-level mutex
// that prevents replay attacks from double-crediting wallets.
export const webhookLogs = pgTable("webhook_logs", {
  id: serial("id").primaryKey(),
  provider: text("provider").notNull(),    // "psb" | "flutterwave" | "swerv"
  eventRef: text("event_ref").notNull(),   // Provider's unique transaction/event ID
  eventType: text("event_type"),           // e.g. "SUCCESSFUL_TRANSACTION"
  /**
   * TWO kinds of row live in this table with DIFFERENT vocabularies, and the old comment here listed
   * only one of them. Reading a row of one kind as the other is how a healthy table looks alarming:
   * production showed 17 `auth_ok` against 1 `processed`, which reads as 17 stuck deliveries and is in
   * fact completely normal.
   *
   * **Receipt rows** — `event_ref` prefixed `receipt_`, written BEFORE authentication so a delivery
   * refused at the door still leaves a trace. `received` → one of `rejected_bad_auth`,
   * `rejected_no_secret`, `auth_ok`, `unrecognised_money`, `money_without_reference`, `ignored`,
   * `ignored_no_event`, `mutex_error`, `queue_unavailable`. `auth_ok` means "the door opened" and
   * nothing more; it is TERMINAL here, because the outcome of the work is carried by the mutex row.
   *
   * **Mutex rows** — `event_ref` is the provider's own reference; this is the exactly-once lock.
   * `pending` → `processed` | `skipped` | `failed`. `processed` and `skipped` are terminal and keep the
   * ref locked so a redelivery cannot re-credit. `failed` is deliberately NOT terminal: the ref is
   * renamed `released:<ts>:<ref>` so the provider's retry can get through.
   *
   * The CARD path differs again — it writes a receipt row here and keeps its per-event outcome in
   * `card_webhook_events`, so a card webhook never reaches `processed` in this table. `auth_ok` is its
   * correct final state.
   */
  status: text("status").notNull().default("processed"),
  processedAt: timestamp("processed_at").defaultNow().notNull(),
}, (t) => ({
  uniqueProviderRef: uniqueIndex("webhook_logs_provider_event_ref_idx").on(t.provider, t.eventRef),
}));
export type WebhookLog = typeof webhookLogs.$inferSelect;

// ── Where an inbound credit came from ───────────────────────────────────────
//
// One row per ledger row whose counterparty the server established at the time the money
// moved — today, inbound bank-rail credits. The `transactions` row is unchanged (same type, same
// amount, same idempotency marker); this table only says WHO it was from, so history, receipts
// and statements can say "Transfer from Ada Obi · PulsePay" instead of "Money added".
//
// `peer_kind = 'pulsepay'` only when the server could prove it: the sender's account number is a
// PulsePay wallet AND the sending bank is the PulsePay partner bank, or the credit pairs with a
// PulsePay customer's own outgoing `bank_transfers` row (same destination account, same amount,
// not already paired). Anything weaker is recorded as an ordinary bank sender.
export const transactionOrigins = pgTable("transaction_origins", {
  id: serial("id").primaryKey(),
  /** The ledger row this describes. One origin per row. */
  transactionId: integer("transaction_id").notNull().unique(),
  /** The customer whose row it is. Every read is scoped to this. */
  userId: varchar("user_id").notNull(),
  /** 'in' for the receiver's credit, 'out' for the sender's paired debit. */
  direction: text("direction").notNull(),
  /** 'pulsepay' (another PulsePay customer) or 'bank' (anyone else). */
  peerKind: text("peer_kind").notNull(),
  /** Set only when peer_kind = 'pulsepay'. The name is read from the user at display time. */
  peerUserId: varchar("peer_user_id"),
  /** The name the sending bank supplied. Shown only for 'bank' senders. */
  peerName: text("peer_name"),
  peerBank: text("peer_bank"),
  /** Last four digits only — enough to recognise, not enough to reuse. */
  peerAccountLast4: text("peer_account_last4"),
  /** 'sender_account', 'bank_transfer_link', 'sender_account+bank_transfer_link' or 'none'. */
  matchMethod: text("match_method").notNull(),
  /** The sender's `bank_transfers` row this credit was paired with. Pairs at most once. */
  linkedBankTransferId: integer("linked_bank_transfer_id"),
  /** The other side's ledger row, when paired. */
  linkedTransactionId: integer("linked_transaction_id"),
  providerRef: text("provider_ref"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({
  byUser: index("transaction_origins_user_idx").on(t.userId),
  linkedOnce: uniqueIndex("transaction_origins_linked_transfer_idx")
    .on(t.linkedBankTransferId, t.direction)
    .where(sql`linked_bank_transfer_id IS NOT NULL`),
}));


// ── Inbound Credit Quarantine (suspense account) ───────────────────────────────
//
// Real money that arrived and CANNOT be attributed to exactly one customer.
//
// WHY THIS EXISTS
// ─────────────────────────────────────────────────────────────────────────────
// Attribution deliberately refuses to guess. `resolveAccountOwner` returns null when
// a NUBAN maps to zero active current-provider accounts, or to more than one — the
// latter being exactly what the retired provider's shared collection accounts
// produced. Refusing is right: crediting an arbitrary customer with someone else's
// deposit has to be clawed back from somebody who did nothing wrong.
//
// But refusing was where it stopped. The handler marked the webhook row `failed`
// with the reason "unattributable", trimmed the queue payload, and returned. The
// money was real, it had left the sender's account, and the only trace on our side
// was a log line and a renamed `released:<ts>:<ref>` row. Nobody was told, and
// nothing listed what was outstanding — so a customer's deposit could sit lost with
// no one able to answer "where is my money?".
//
// This table is the suspense account: an explicit, queryable, alertable record of
// every credit being held, with enough detail to reconcile it against the provider's
// statement and hand it to the right person.
//
// WHAT IT IS NOT
// ─────────────────────────────────────────────────────────────────────────────
// It is not a ledger and it is NOT a balance. Nothing here has been credited to any
// wallet. Resolving a row is a human decision recorded here; the money movement
// still happens through the normal credit path so that it is a real transaction with
// real idempotency.
export const inboundCreditQuarantine = pgTable("inbound_credit_quarantine", {
  id: serial("id").primaryKey(),
  provider: text("provider").notNull(),
  /** The provider's stable reference for the credit. The key to reconcile against. */
  providerRef: text("provider_ref").notNull(),
  eventKind: text("event_kind"),
  /**
   * The PROVIDER-CONFIRMED amount, never the webhook-stated one.
   *
   * The handler only reaches quarantine after a server-to-server confirmation, so
   * this figure is the provider's. A webhook-stated amount is attacker-nameable and
   * must not be recorded here as though it were fact.
   */
  amount: numeric("amount", { precision: 14, scale: 2 }).notNull(),
  /** The destination NUBAN the sender paid into — the thing that could not be resolved. */
  accountNumber: text("account_number"),
  /**
   * Why it could not be banked. Drives the operator's next step:
   *   "no_active_account"  — the NUBAN matches no active current-provider row
   *   "ambiguous_account"  — more than one active row holds it; a human must decide
   *   "no_beneficiary"     — a card credit with no provider-verified beneficiary
   *   "pnd_restricted"     — the owner is known but under Post No Debit, so it is held
   *                          rather than commingled with spendable balance
   *   "wallet_not_found"   — the owner is known and has no wallet row. Provision one,
   *                          then release this to them.
   *   "cap_exceeded"       — crediting would breach the owner's KYC balance cap. Either
   *                          upgrade their tier or return the money to the sender.
   *
   * The last three name a KNOWN customer, so they are not strictly "unattributable" —
   * but they are the same problem operationally (confirmed money that must not enter a
   * balance yet) and the same register is the right place for them. Splitting them into
   * a second table would mean two lists to reconcile and one of them getting forgotten.
   */
  reason: text("reason").notNull(),
  /**
   * Sender details, kept ONLY on this table and ONLY while a credit is outstanding.
   *
   * This is third-party PII, which is why the durable webhook queue stopped storing
   * the raw body. It is retained here because it is the single most useful thing for
   * identifying who a stranded payment belongs to, and because a sender who has lost
   * money is entitled to have it traced.
   */
  senderName: text("sender_name"),
  senderAccountNumber: text("sender_account_number"),
  senderBank: text("sender_bank"),
  /** open → resolved (credited to a customer) | returned (sent back) | rejected (not ours) */
  status: text("status").notNull().default("open"),
  /**
   * How many times the provider has redelivered this credit while it stayed stuck.
   *
   * A failed event releases its mutex ref on purpose so provider retries remain a
   * working recovery path — which means an unattributable credit arrives again and
   * again. Counting the redeliveries on ONE row, rather than inserting a new row each
   * time, is what keeps the queue readable.
   */
  attempts: integer("attempts").notNull().default(1),
  lastSeenAt: timestamp("last_seen_at").defaultNow().notNull(),
  /** Set when an operator closes the row. Free text: what was done and why. */
  resolutionNote: text("resolution_note"),
  /**
   * The admin who closed it, and the customer it was ultimately credited to.
   *
   * Deliberately NOT foreign keys, which is a departure from the rest of this schema and
   * is the point. This row records that a decision was taken about somebody else's money,
   * and it has to survive both parties' accounts being deleted — a resolved quarantine
   * entry is reconciliation evidence, and the value of "who authorised this" does not
   * expire when that person leaves.
   *
   * A foreign key would force one of two bad outcomes when an account is erased: either
   * the delete fails on a table it has never heard of, or the reference is cascaded away
   * and the audit trail quietly loses its author. Storing the id plainly keeps the record
   * intact and leaves it to the reader to notice the account is gone.
   *
   * (This used to cite `/api/admin/users/bulk-delete`, which walked an explicit table list
   * and hard-deleted every customer. That route has been removed — erasure now goes through
   * the staged lifecycle in `accountLifecycle.ts` — but the reasoning stands for any erasure
   * path, which is why the column is still a plain varchar.)
   */
  resolvedBy: varchar("resolved_by"),
  creditedUserId: varchar("credited_user_id"),
  resolvedAt: timestamp("resolved_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({
  /**
   * One row per stuck credit, for ever.
   *
   * Total, not partial on `status`: once a credit has been quarantined and resolved, a
   * later redelivery of the same reference must NOT open a second quarantine row —
   * that would invite an operator to credit the same money twice. The redelivery
   * increments `attempts` on the closed row instead, where the resolution note is
   * visible.
   */
  uniqueProviderRef: uniqueIndex("inbound_credit_quarantine_provider_ref_idx")
    .on(t.provider, t.providerRef),
}));
export type InboundCreditQuarantine = typeof inboundCreditQuarantine.$inferSelect;

/** An unattributable credit still waiting on a human. */
export const QUARANTINE_STATUS_OPEN = "open" as const;

/**
 * Every reason confirmed money may be held instead of banked.
 *
 * Declared here rather than inline in the storage layer because it is the vocabulary an
 * operator reads and acts on, and it was previously restated in two separate places in
 * `storage.ts` — which is how "wallet_not_found" gets added to one signature and not the
 * other, and the compiler stops helping.
 *
 * `reason` is a plain `text` column with no CHECK constraint, so this union is the ONLY
 * thing keeping the values consistent. Widen it here, never at a call site.
 */
export type QuarantineReason =
  | "no_active_account"
  | "ambiguous_account"
  | "no_beneficiary"
  | "pnd_restricted"
  | "wallet_not_found"
  | "cap_exceeded";

// ── Outbound Request Idempotency ──────────────────────────────────────────────
//
// webhook_logs above makes INBOUND provider events idempotent. This table does
// the same for OUTBOUND money movement initiated by a customer, which previously
// had no database-level protection at all.
//
// What it replaces: three `checkDuplicate*` helpers that ran an unlocked SELECT
// over "same amount + same counterparty in the last 120 seconds". That predicate
// was wrong in both directions. It rejected legitimate repeat payments (paying
// the same person twice in two minutes is a normal thing to do), and because the
// SELECT ran outside the transaction that performed the debit, two concurrent
// submissions could both observe "no duplicate" and both pay. A time window
// cannot express intent; only the client can say "this is a retry of that
// request, not a new one", and that is what an idempotency key is.
//
// The UNIQUE index is the actual mutex. Everything else here is bookkeeping so a
// retry can be answered with the original outcome instead of a second payment.
export const idempotencyKeys = pgTable("idempotency_keys", {
  id: serial("id").primaryKey(),
  userId: text("user_id").notNull(),
  // Route-level namespace, e.g. "transfer.external". Keeps a key reused across
  // two different operations from colliding.
  scope: text("scope").notNull(),
  // Client-supplied Idempotency-Key, or a server-derived "auto:<hash>" when the
  // caller did not send one.
  requestKey: text("request_key").notNull(),
  // Hash of the semantic request fields. Guards against a client reusing one key
  // for two genuinely different payments, which must be an error rather than a
  // silent replay of the wrong response.
  fingerprint: text("fingerprint").notNull(),
  // in_progress   — claimed, handler still running. A concurrent retry must wait.
  // completed     — handler finished; response_status/body replay verbatim.
  // indeterminate — the provider call may or may not have moved money (timeout).
  //                 The key is deliberately NOT released: re-running is how you
  //                 pay twice. Requires reconciliation, not a retry.
  state: text("state").notNull().default("in_progress"),
  responseStatus: integer("response_status"),
  responseBody: text("response_body"),
  /**
   * What money this key is bound to, once money has actually started moving.
   *
   * Null until a handler declares it. Set by `bindMoneyInFlight` at the moment the
   * customer has been debited or a provider request has been accepted — i.e. the moment
   * after which re-running the handler would charge them twice.
   *
   * ## What it is for
   *
   * The `idempotent()` middleware settles from `res.json`, and its `res.on("close")`
   * fallback used to DELETE the key so a customer was not permanently blocked from
   * retrying "a payment that never happened". That reasoning is right for a request that
   * died before doing anything and wrong for one that died after debiting: deleting the
   * key there is what lets a retry debit and vend a second time.
   *
   * The middleware cannot tell those two cases apart on its own — only the handler knows.
   * This column is that signal, made durable rather than kept in memory, so a hard crash
   * leaves the same evidence a socket close does.
   *
   * ## Who reads it
   *
   * `reconcileBoundIdempotencyKeys`. It promotes a stale bound `in_progress` row to
   * `indeterminate` (a crashed handler, otherwise neither aged out nor counted anywhere),
   * and releases a parked key once the transaction named here reaches a terminal state — at
   * which point the ambiguity the key was protecting no longer exists.
   *
   * That consumer is what makes the block temporary. Written without it, this column was
   * write-only and the block was permanent.
   *
   * Format is `<kind>:<id>` plus any provider reference, e.g.
   * `bill.airtime:tx=8123 ref=9PA000000000008123`. Free text on purpose: it is read by a
   * person reconciling an `indeterminate` key against the provider, not parsed.
   */
  moneyRef: text("money_ref"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  settledAt: timestamp("settled_at"),
}, (t) => ({
  uniqueUserScopeKey: uniqueIndex("idempotency_keys_user_scope_key_idx").on(
    t.userId, t.scope, t.requestKey,
  ),
}));
export type IdempotencyKey = typeof idempotencyKeys.$inferSelect;

// ── Admin Invites ─────────────────────────────────────────────────────────────
export const adminInvites = pgTable("admin_invites", {
  id: serial("id").primaryKey(),
  email: text("email").notNull(),
  role: text("role").notNull().default("admin"),
  /**
   * The staffing details the issuing officer sets, carried on the invitation.
   *
   * Set by the SUPER-ADMIN who sends the invite, not by the person accepting it. A staffing record
   * is issued by the organisation: somebody assigning themselves to "EXECUTIVE" on a signup form is
   * not a control, and the department is what a compliance export groups by. The invitee still types
   * their own first/last name for their app profile — this is the name the audit trail resolves to.
   *
   * Nullable in the column so the migration could add it to a table with rows in it; the create
   * route requires both, and an invitation issued without them cannot be accepted.
   */
  fullName: text("full_name"),
  department: text("department"),
  token: text("token").notNull().unique(),
  invitedBy: text("invited_by").notNull(),
  createdAt: timestamp("created_at").defaultNow(),
  expiresAt: timestamp("expires_at").notNull(),
  usedAt: timestamp("used_at"),
});
export type AdminInvite = typeof adminInvites.$inferSelect;

// ── Saved Beneficiaries ───────────────────────────────────────────────────────
export const savedBeneficiaries = pgTable("saved_beneficiaries", {
  id: serial("id").primaryKey(),
  userId: text("user_id").notNull(),
  accountNumber: text("account_number").notNull(),
  accountName: text("account_name").notNull(),
  bankCode: text("bank_code").notNull().default("internal"),
  bankName: text("bank_name").notNull().default("PulsePay"),
  transferType: text("transfer_type").notNull().default("external"),
  lastUsedAt: timestamp("last_used_at").defaultNow(),
  useCount: integer("use_count").notNull().default(1),
}, (t) => ({
  uniqueUserAccount: uniqueIndex("saved_beneficiaries_user_account_idx").on(t.userId, t.accountNumber),
}));
export type SavedBeneficiary = typeof savedBeneficiaries.$inferSelect;

// ── Security Events (telemetry / audit) ──────────────────────────────────────
export const securityEvents = pgTable("security_events", {
  id: serial("id").primaryKey(),
  type: text("type").notNull(),
  severity: text("severity").notNull().default("low"),
  userId: varchar("user_id"),
  ipAddress: text("ip_address"),
  endpoint: text("endpoint"),
  details: text("details"),
  createdAt: timestamp("created_at").defaultNow(),
  /**
   * When an administrator marked this event as dealt with, and who.
   *
   * Added because the panel had no concept of an unread event, so it could not tell anyone
   * that something needed attention — and a personal email inbox was doing that job
   * instead. An event log you cannot work through is a log; a queue is what replaces email.
   *
   * `acknowledgedNote` is optional and free text: "known, chasing 9PSB" is worth more to
   * the next person than the fact that somebody clicked a button.
   */
  acknowledgedAt: timestamp("acknowledged_at"),
  acknowledgedBy: varchar("acknowledged_by"),
  acknowledgedNote: text("acknowledged_note"),
}, (t) => ({
  /**
   * The fastest-growing table in the system — `logSecurityEvent` writes to it from the
   * authentication paths — and it had the worst index coverage: none.
   *
   * The admin security view orders by recency and optionally filters by severity or type,
   * so all three shapes are covered. Writes stay cheap because these are narrow b-trees
   * on an append-only table.
   */
  recent: index("security_events_created_idx").on(t.createdAt.desc()),
  bySeverity: index("security_events_severity_created_idx").on(t.severity, t.createdAt.desc()),
  byType: index("security_events_type_created_idx").on(t.type, t.createdAt.desc()),
}));
export type SecurityEvent = typeof securityEvents.$inferSelect;

// ── Active Sessions (user device tracker) ────────────────────────────────────
export const activeSessions = pgTable("active_sessions", {
  id: serial("id").primaryKey(),
  userId: varchar("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  sessionToken: text("session_token").notNull().unique(),
  deviceInfo: text("device_info"),
  /**
   * The hardware model the handset reported about itself, sanitised — "Pixel 8 Pro".
   *
   * A SEPARATE column from `device_info` rather than folded into it, and that separation
   * is the security property rather than tidiness: `device_info` is derived by the server
   * from `X-Pulse-Client` and cannot be chosen by the client, so keeping the two apart
   * means a spoofed model can never misrepresent what KIND of session it is. The UI shows
   * both, model first.
   *
   * Written once, by the login paths that create the session row, and never updated. See
   * api-server/src/deviceModel.ts for the whole trade-off, including the objection in
   * `describeSessionDevice` that this had to answer.
   *
   * Null for every browser session and for any app build that does not send the header.
   */
  deviceModel: text("device_model"),
  ipAddress: text("ip_address"),
  lastActive: timestamp("last_active").defaultNow(),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => ({
  /** "My devices", and the revoke-all-others path. Only session_token was indexed. */
  byUser: index("active_sessions_user_idx").on(t.userId),
}));
export type ActiveSession = typeof activeSessions.$inferSelect;

// ── Refresh Tokens (mobile bearer authentication) ─────────────────────────────
/**
 * Rotating refresh tokens for the native app, organised into families.
 *
 * ## Why a table, when `sessions` already exists
 *
 * The browser keeps its credential in a `Secure; HttpOnly; SameSite=None` cookie,
 * which the platform will not let JavaScript read and will not let another origin
 * send. A native app has no such envelope: whatever it holds, it holds as a plain
 * string in the Keychain/Keystore, and it must hold it for weeks rather than
 * minutes because retyping a password on a phone is the thing customers complain
 * about. Those two facts together are why the mobile credential is split in half —
 * a 15-minute access token that is presented on every request, and a 30-day
 * refresh token that is presented only to mint the next access token.
 *
 * That split only buys anything if the long-lived half is REVOCABLE and its use is
 * OBSERVABLE, and a stateless token is neither. Hence a row per token.
 *
 * ## Families, and what they are for
 *
 * Every refresh mints a new token and retires the one that was used, so a stolen
 * copy is only useful until the legitimate app next refreshes. The hard part is
 * noticing the theft. All tokens descended from one sign-in share a `family_id`,
 * and a retired token is kept rather than deleted — so if a token that has already
 * been rotated is presented a second time, exactly one of two things happened: the
 * app retried a refresh whose response it never received, or somebody is replaying
 * a copy. Both are answered the same way, by revoking the whole family: the honest
 * client recovers by signing in again, and the thief's lineage dies with it.
 *
 * This is why `rotated_at` and `replaced_by_hash` exist. Deleting a spent token
 * would make a replay indistinguishable from a token that was never issued.
 *
 * ## What is stored
 *
 * Only SHA-256 digests, never a token. A dump of this table authenticates nobody.
 * `session_id` is the express-session row the family currently backs, so revoking a
 * family can also destroy the session it speaks for — without it, revocation would
 * leave a live 15-minute access token with nothing to invalidate it.
 *
 * `last_used_at` is load bearing beyond audit: it seeds the step-up idle clock when
 * a refresh has to rebuild a session that has since been evicted. See
 * `requireRecentActivity` in the api-server's security.ts, and refreshTokenStore.ts.
 */
export const refreshTokens = pgTable("refresh_tokens", {
  id: serial("id").primaryKey(),
  /** Rotation lineage. Shared by every token descended from one sign-in. */
  familyId: text("family_id").notNull(),
  /** SHA-256 hex of the token. The token itself is never stored. */
  tokenHash: text("token_hash").notNull().unique(),
  userId: varchar("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  /** The handset this family was minted for. Re-checked on every rotation. */
  deviceId: text("device_id"),
  /** The express-session id this family currently speaks for. */
  sessionId: text("session_id"),
  clientKind: text("client_kind"),
  deviceInfo: text("device_info"),
  ipAddress: text("ip_address"),
  issuedAt: timestamp("issued_at").defaultNow(),
  expiresAt: timestamp("expires_at").notNull(),
  /** When this token was spent by a rotation. NULL means it is still current. */
  rotatedAt: timestamp("rotated_at"),
  /** The token that replaced this one, for tracing a replayed lineage. */
  replacedByHash: text("replaced_by_hash"),
  /** Set on every token in the family when the family is revoked. */
  revokedAt: timestamp("revoked_at"),
  revokedReason: text("revoked_reason"),
  lastUsedAt: timestamp("last_used_at"),
}, (t) => ({
  /** Revocation and replay detection both work family-wide. */
  byFamily: index("refresh_tokens_family_idx").on(t.familyId),
  /** "Sign out everywhere", and the per-user cap. */
  byUser: index("refresh_tokens_user_idx").on(t.userId),
  /** Retention sweeps. */
  byExpiry: index("refresh_tokens_expires_idx").on(t.expiresAt),
}));
export type RefreshToken = typeof refreshTokens.$inferSelect;

// ── User Notifications ────────────────────────────────────────────────────────
export const notifications = pgTable("notifications", {
  id: serial("id").primaryKey(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  body: text("body").notNull(),
  type: text("type").notNull().default("info"),
  isRead: boolean("is_read").notNull().default(false),

  // ── Rich broadcast fields (see notifications/broadcast.ts) ──────────────────
  /**
   * MONEY | SECURITY | ACCOUNT | NEWS — the feed's filter tabs.
   *
   * Nullable, and that is the migration story rather than an oversight. Both clients already
   * derive a category from the free-string `type` via `CATEGORY_BY_TYPE` in the mobile app, so
   * every existing row has a working category without a backfill. A null here means "derive it
   * as before"; a value means the server has decided, which is the only way a broadcast can
   * choose its own tab — `type` for a broadcast is `info`, and every `info` row maps to
   * ACCOUNT, so a news announcement would otherwise be unable to appear under News.
   */
  category: varchar("category", { length: 16 }),
  /** Icon badge key, e.g. `wallet`, `shield`, `bell`, `gift`, `card`. Nullable → derive from category. */
  iconType: varchar("icon_type", { length: 24 }),
  /** One-line preview for the feed row. Nullable → fall back to `body`, truncated by the client. */
  shortSummary: text("short_summary"),
  /** Optional banner, shown in the detail sheet only. Never in the feed row. */
  imageUrl: text("image_url"),
  /** INTERNAL_ROUTE | EXTERNAL_URL | NONE. Null is NONE. */
  actionType: varchar("action_type", { length: 16 }),
  /**
   * Where the CTA goes. An in-app path for INTERNAL_ROUTE, an https URL for EXTERNAL_URL.
   *
   * Resolved against the mobile app's existing `NOTIFICATION_ROUTES` allowlist, NOT passed to
   * `router.push` directly — an admin-authored string reaching the router unchecked is a
   * navigation injection, and the allowlist already exists for exactly this reason on the push
   * side.
   */
  actionTarget: text("action_target"),
  /** Button label, e.g. "Get Your Card". Null → no button even if a target is set. */
  actionLabel: varchar("action_label", { length: 48 }),
  /**
   * Groups the per-user rows of one broadcast.
   *
   * Per-user rows rather than one global row with a nullable `user_id`, because `is_read` is
   * per person: a single shared row cannot record that Ada has read it and Ben has not. The
   * brief's own schema asked for both a nullable `user_id` and an `is_read` flag, and those two
   * requirements are mutually exclusive.
   *
   * Null for an ordinary transactional notification, which belongs to nobody but its recipient.
   */
  broadcastId: varchar("broadcast_id", { length: 64 }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({
  /**
   * A customer's notification list, in the order it is read.
   *
   * `user_id` had no index — the `.references()` foreign key does NOT create one in
   * PostgreSQL, which is the trap here. There are seven distinct query sites filtering on
   * it, including the unread-count fetch both clients make on every app open, so this was
   * a sequential scan of the global notifications table on a screen that renders on launch.
   */
  byUser: index("notifications_user_created_idx").on(t.userId, t.createdAt.desc()),
  /**
   * "Show me this broadcast's rows", for the admin history and for deleting one.
   *
   * The existing admin list groups sent broadcasts by matching `title` + `body` in JavaScript,
   * which is fragile in a way that matters: two separate messages that happen to share wording
   * appear as one broadcast, and deleting one deletes both. This index is what lets that become
   * a real grouping key.
   */
  byBroadcast: index("notifications_broadcast_idx").on(t.broadcastId),
}));
export type Notification = typeof notifications.$inferSelect;
export const insertNotificationSchema = createInsertSchema(notifications).omit({ id: true, createdAt: true });
export type InsertNotification = typeof notifications.$inferInsert;

// ── Disputes ──────────────────────────────────────────────────────────────────
export const disputes = pgTable("disputes", {
  id: uuid("id").primaryKey().defaultRandom(),
  transactionRef: text("transaction_ref").notNull(),
  transactionType: text("transaction_type").notNull().default("transfer"),
  amount: numeric("amount", { precision: 10, scale: 2 }).notNull(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  issueType: text("issue_type").notNull(),
  status: text("status").notNull().default("PENDING"),
  userComment: text("user_comment"),
  adminNotes: text("admin_notes"),
  recipientName: text("recipient_name"),
  recipientBank: text("recipient_bank"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export type Dispute = typeof disputes.$inferSelect;
export type InsertDispute = typeof disputes.$inferInsert;
export const insertDisputeSchema = createInsertSchema(disputes).omit({ id: true, createdAt: true, updatedAt: true });

/* ────────────────────────────────────────────────────────────────────────────
 * SUPPORT TICKETS — the single support case record
 *
 * Support used to be four unrelated systems: `support_messages` (public form),
 * `chat_rooms`/`chat_messages` (live chat, which the admin UI already called
 * "tickets"), `guest_support_messages` (landing page, read-only in admin, replied
 * to by mailto), and `disputes` (transaction complaints, admin-created only,
 * uppercase status vocabulary of its own). Four inboxes, three status
 * vocabularies, no reference number a customer could quote, and no way to see a
 * complaint and its conversation in one place.
 *
 * These three tables replace all four. The ticket is the primary object; AI and
 * human agents are service layers that act on it. Chat rooms remain for the live
 * transport only — see migrate_support_tickets.ts for how existing records were
 * carried across rather than discarded.
 * ──────────────────────────────────────────────────────────────────────────── */

export const supportTickets = pgTable(
  "support_tickets",
  {
    id: serial("id").primaryKey(),
    /** Customer-quotable reference, e.g. PP-102394. Unique, never reused. */
    reference: text("reference").notNull().unique(),
    /**
     * Null for a public/landing-page complaint: the submitter has no account yet.
     * Staff can associate one later, which is why this is nullable rather than a
     * placeholder user.
     */
    userId: varchar("user_id").references(() => users.id),
    /** Where the ticket came from: app | transaction | public. */
    source: text("source").notNull().default("app"),
    category: text("category").notNull(),
    issueType: text("issue_type").notNull(),
    subject: text("subject").notNull(),
    description: text("description").notNull(),
    /**
     * SUBMITTED | RECEIVED | UNDER_REVIEW | ACTION_REQUIRED | ESCALATED
     * | RESOLVED | CLOSED. Uppercase to match the disputes convention it
     * absorbs; the customer-facing label is derived, never stored.
     */
    status: text("status").notNull().default("SUBMITTED"),
    priority: text("priority").notNull().default("normal"), // low | normal | high | urgent
    /**
     * The staff account holding the case (staff_accounts.id). Older rows may hold a users.id from
     * before the staff console. No foreign key, because the two id spaces differ.
     */
    assignedToAdminId: varchar("assigned_to_admin_id"),
    assignedToName: text("assigned_to_name"),
    assignedAt: timestamp("assigned_at"),
    /** Set by the agent when they need a file. While true the customer can upload to the case. */
    customerUploadsOpen: boolean("customer_uploads_open").notNull().default(false),
    /** Set when an agent closes uploads. Overrides the short upload window after a new report. */
    customerUploadsLocked: boolean("customer_uploads_locked").notNull().default(false),
    /** The department the case is with (support/departments.ts). NULL is Customer Support. */
    department: text("department"),

    // ── Contact details for a public complaint ─────────────────────────────
    contactName: text("contact_name"),
    contactEmail: text("contact_email"),
    contactPhone: text("contact_phone"),

    // ── Attached transaction context ──────────────────────────────────────
    // Denormalised on purpose. A ticket is a historical record of what the
    // customer was looking at when they complained; if the transaction is later
    // amended or the row is archived, the case must still show what was reported.
    transactionId: integer("transaction_id"),
    transactionReference: text("transaction_reference"),
    transactionType: text("transaction_type"),
    transactionAmount: numeric("transaction_amount", { precision: 12, scale: 2 }),
    transactionStatus: text("transaction_status"),
    transactionDate: timestamp("transaction_date"),
    transactionCounterparty: text("transaction_counterparty"),
    transactionProviderRef: text("transaction_provider_ref"),

    // ── Lifecycle ─────────────────────────────────────────────────────────
    resolution: text("resolution"),
    resolvedAt: timestamp("resolved_at"),
    closedAt: timestamp("closed_at"),
    escalatedAt: timestamp("escalated_at"),
    /** Bounded to stop a resolved case being reopened indefinitely. */
    reopenCount: integer("reopen_count").notNull().default(0),
    /** Set when the customer confirms the resolution was correct. */
    resolutionConfirmedAt: timestamp("resolution_confirmed_at"),
    /*
     * ── DID IT ACTUALLY HELP? ────────────────────────────────────────────────
     *
     * Nothing asked, ever. `resolution_confirmed_at` above was the only signal that a customer agreed
     * with a resolution — and it is set by a button whose job is to make a screen stop nagging them,
     * which is a dismissal rather than satisfaction.
     *
     * `NULL` means not asked or not answered, and must stay distinguishable from both answers: a
     * default of `false` would record every historical case, and every case a customer ignored, as a
     * dissatisfied one. That is a worse lie than having no data.
     *
     * See `migrate_support_csat.ts` for why this is a yes/no rather than a five-star score — the
     * short version being that the answer routes the case, and a score would only decorate it.
     */
    satisfactionResolved: boolean("satisfaction_resolved"),
    satisfactionAt: timestamp("satisfaction_at"),
    /** Offered only on a "No" — a dissatisfied answer with no reason is the least actionable one. */
    satisfactionComment: text("satisfaction_comment"),
    lastCustomerReplyAt: timestamp("last_customer_reply_at"),
    lastAgentReplyAt: timestamp("last_agent_reply_at"),
    /** True once PulseAssist has answered on this ticket. */
    aiAssisted: boolean("ai_assisted").notNull().default(false),
    /*
     * ── Service levels ──────────────────────────────────────────────────────
     *
     * There was no SLA concept anywhere: no first-response target, no resolution
     * target, no breach flag, no report. The only commitments were prose in email
     * copy ("24–72 hours" on a dispute email) with nothing measuring them. So a
     * customer could not see when to expect a reply, and nobody could answer "how
     * many cases are overdue right now" — the first question a complaint-handling
     * function is judged on.
     *
     * Deadlines are computed at creation and STORED rather than derived on read,
     * so the overdue queue is a WHERE clause instead of a full scan, and a case
     * opened under one promise is not retroactively judged against a later one.
     */
    firstResponseDueAt: timestamp("first_response_due_at"),
    resolutionDueAt: timestamp("resolution_due_at"),
    /**
     * When a HUMAN agent first replied. An AI reply deliberately does not set
     * this: an automated answer is useful but it is not the platform taking
     * responsibility, and counting it would let the SLA read green while nobody
     * had actually looked at the case.
     */
    firstRespondedAt: timestamp("first_responded_at"),
    /** Set once a deadline passes unmet, so breaches stay countable afterwards. */
    slaBreachedAt: timestamp("sla_breached_at"),
    /*
     * ── Structured outcome ──────────────────────────────────────────────────
     *
     * `resolution` is free text and stays — it is what the customer reads. A code
     * is recorded alongside it so the same facts are countable: how many disputes
     * ended in a refund, provider fault vs customer error, and whether one root
     * cause is generating many cases. See support/resolution.ts.
     */
    resolutionCode: text("resolution_code"),
    /**
     * Whether money went back to the customer. A flag, not something inferred
     * from prose — it is the most consequential fact about a payment complaint and
     * has to be reconcilable against the actual credits.
     */
    refundIssued: boolean("refund_issued").notNull().default(false),
    refundAmount: numeric("refund_amount", { precision: 12, scale: 2 }),
    /**
     * Links a case to the card chargeback raised from it. `card_chargebacks` was
     * admin-only and entirely disconnected from the ticket the customer filed, so
     * nothing tied "customer reported an unauthorised charge" to "we raised a
     * chargeback with the issuer".
     */
    chargebackId: integer("chargeback_id"),
    /**
     * The case this one continues. CLOSED is terminal by design — a closed case is
     * reopened by creating a linked ticket rather than rewriting history — but
     * there was no column to record the link, so that design was aspirational.
     */
    linkedTicketId: integer("linked_ticket_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [
    index("idx_support_tickets_user").on(t.userId),
    index("idx_support_tickets_status").on(t.status),
    index("idx_support_tickets_assigned").on(t.assignedToAdminId),
    index("idx_support_tickets_created").on(t.createdAt),
  ],
);

export const supportTicketMessages = pgTable(
  "support_ticket_messages",
  {
    id: serial("id").primaryKey(),
    ticketId: integer("ticket_id")
      .notNull()
      .references(() => supportTickets.id, { onDelete: "cascade" }),
    /** customer | agent | ai | system */
    authorType: text("author_type").notNull(),
    authorId: varchar("author_id"),
    authorName: text("author_name").notNull(),
    body: text("body").notNull(),
    /**
     * Internal notes are for staff only and are filtered out of every
     * customer-facing read. Kept in the same table so the agent sees one
     * chronological thread instead of reconciling two.
     */
    isInternalNote: boolean("is_internal_note").notNull().default(false),

    /**
     * ── Email-channel metadata ───────────────────────────────────────────────
     *
     * Deliberately provider-NEUTRAL. These three columns describe "this message
     * travelled over email", not "this message travelled over Resend". Switching
     * EMAIL_PROVIDER therefore needs no migration and no backfill: historic rows
     * keep the name of the provider that actually carried them, which is what
     * makes an old thread still auditable after a switch.
     *
     * `channel` is how the message reached us. Anything created in the app or the
     * admin console stays "app"; only the inbound-email pipeline and outbound
     * email sends set "email".
     */
    channel: text("channel").notNull().default("app"),

    /**
     * The provider's own id for the underlying email — RFC-5322 Message-ID for
     * inbound, whatever the provider returns at send time for outbound.
     *
     * This is what lets a reply that quotes no reference still land on the right
     * case: an inbound In-Reply-To/References header is matched against the
     * providerMessageId we stored when we sent the message being replied to.
     */
    providerMessageId: text("provider_message_id"),

    /**
     * Which provider carried it. Diagnostic only — no business logic may branch
     * on this value, or the abstraction is worthless.
     */
    emailProvider: text("email_provider"),

    /**
     * The provider's unique id for the inbound webhook event, for inbound rows
     * only.
     *
     * The unique index below is the real idempotency guarantee. Postgres permits
     * unlimited NULLs in a unique index, so app-authored messages are unaffected
     * while a replayed webhook cannot insert a second copy even if two workers
     * process it simultaneously — the second insert raises 23505 rather than
     * duplicating a customer's reply in the thread.
     */
    inboundProviderEventId: text("inbound_provider_event_id"),

    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("idx_support_ticket_messages_ticket").on(t.ticketId),
    uniqueIndex("support_ticket_messages_inbound_event_idx").on(t.inboundProviderEventId),
    index("idx_support_ticket_messages_provider_msg").on(t.providerMessageId),
  ],
);


/**
 * Inbound email attachments — metadata only, deliberately.
 *
 * The bytes are NOT copied here or onto local disk. Two reasons:
 *
 *   1. A container filesystem is ephemeral. KYC uploads already prove what that
 *      costs: documents written to local disk vanish on the next redeploy. There
 *      is no object store configured yet, so persisting attachment bytes would
 *      manufacture a second silent data-loss bug rather than a feature.
 *   2. Providers already host the content behind an expiring signed URL and none
 *      of them guarantee that URL is durable, so the URL itself must not be
 *      treated as storage either. It is fetched on demand through the provider
 *      adapter when an agent actually opens the file.
 *
 * `providerAttachmentId` + the message's provider ids are enough to re-request
 * the content at any time, which is why nothing here is provider-specific beyond
 * the recorded provider name.
 */
export const supportTicketAttachments = pgTable(
  "support_ticket_attachments",
  {
    id: serial("id").primaryKey(),
    ticketId: integer("ticket_id")
      .notNull()
      .references(() => supportTickets.id, { onDelete: "cascade" }),
    messageId: integer("message_id")
      .notNull()
      .references(() => supportTicketMessages.id, { onDelete: "cascade" }),
    filename: text("filename").notNull(),
    contentType: text("content_type"),
    sizeBytes: integer("size_bytes"),
    /** "inline" | "attachment" — inline images are part of the body, not a document. */
    contentDisposition: text("content_disposition"),
    /** The provider's id for this attachment, used to re-request the content. */
    providerAttachmentId: text("provider_attachment_id"),
    /** The provider's id for the email carrying it. */
    providerEmailId: text("provider_email_id"),
    emailProvider: text("email_provider"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("idx_support_ticket_attachments_ticket").on(t.ticketId),
    index("idx_support_ticket_attachments_message").on(t.messageId),
  ],
);

export const supportTicketEvents = pgTable(
  "support_ticket_events",
  {
    id: serial("id").primaryKey(),
    ticketId: integer("ticket_id")
      .notNull()
      .references(() => supportTickets.id, { onDelete: "cascade" }),
    /** created | status_changed | assigned | escalated | resolved | closed | reopened | confirmed */
    type: text("type").notNull(),
    fromStatus: text("from_status"),
    toStatus: text("to_status"),
    /** customer | agent | ai | system */
    actorType: text("actor_type").notNull(),
    actorId: varchar("actor_id"),
    actorName: text("actor_name"),
    detail: text("detail"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [index("idx_support_ticket_events_ticket").on(t.ticketId)],
);

export type SupportTicket = typeof supportTickets.$inferSelect;
export type InsertSupportTicket = typeof supportTickets.$inferInsert;
export type SupportTicketMessage = typeof supportTicketMessages.$inferSelect;
export type SupportTicketEvent = typeof supportTicketEvents.$inferSelect;
export type SupportTicketAttachment = typeof supportTicketAttachments.$inferSelect;

/*
 * ── Push notifications (Expo) ────────────────────────────────────────────────
 *
 * Replaces `push_subscriptions`, which stored the browser Web Push shape
 * `{ endpoint, p256dh, auth }` and could not hold a device token at all. That
 * table is dropped by migrate_push_devices.ts.
 *
 * Three tables rather than one, because sending is asynchronous in two stages and
 * each stage has to survive a restart:
 *
 *   push_devices   who we can reach
 *   push_outbox    what we intend to say, and whether we have said it
 *   push_receipts  tickets we are waiting to hear the outcome of
 */

export const pushDevices = pgTable(
  "push_devices",
  {
    id: serial("id").primaryKey(),
    userId: varchar("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    /** An Expo push token, `ExponentPushToken[...]`. */
    token: text("token").notNull(),
    /** "ios" | "android". Kept for diagnostics and per-platform payload limits. */
    platform: varchar("platform", { length: 16 }).notNull(),
    /** The client's install id. Diagnostics only — a token identifies the install. */
    deviceId: text("device_id"),
    /**
     * Set when Expo reports the token is dead, rather than deleting the row.
     *
     * "Was this customer notified?" is asked after disputes, and a deleted row
     * cannot answer it. A device that comes back is issued a new token anyway, and
     * re-registering a disabled token clears this.
     */
    disabledAt: timestamp("disabled_at"),
    disabledReason: varchar("disabled_reason", { length: 48 }),
    lastSeenAt: timestamp("last_seen_at").defaultNow().notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    /*
     * UNIQUE on the token alone, deliberately not on (user_id, token).
     *
     * An Expo token identifies one app install, globally. Sign user A out and user
     * B in on the same handset and Expo issues the SAME token, so registration has
     * to reassign it. Keyed per user, A's row would survive and B's phone would
     * receive A's transaction alerts — a data leak, not an annoyance.
     */
    uniqueIndex("idx_push_devices_token").on(table.token),
    index("idx_push_devices_user").on(table.userId),
  ],
);
export type PushDevice = typeof pushDevices.$inferSelect;

export const pushOutbox = pgTable(
  "push_outbox",
  {
    id: serial("id").primaryKey(),
    /**
     * Identifies the logical event, not the row.
     *
     * UNIQUE, so a replayed webhook or a re-invoked handler cannot enqueue the same
     * notification twice. This is the only duplicate protection that does not depend
     * on a caller remembering to check.
     */
    dedupeKey: text("dedupe_key").notNull(),
    userId: varchar("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    body: text("body").notNull(),
    /** Client-side routing hints, e.g. `{ url: "/cards" }`. */
    data: jsonb("data").notNull().default({}),
    /**
     * Optional banner image for a rich (big-picture) push — the OPay-style
     * marketing notification. Carried through to Expo's `richContent.image`, which
     * renders a big picture on Android automatically. Null for the ordinary
     * transactional pushes, which are text-only by design.
     */
    imageUrl: text("image_url"),
    /** Android channel id. See notificationsLogic.ts in the mobile app. */
    channelId: varchar("channel_id", { length: 32 }).default("general").notNull(),
    /** pending | sent | abandoned */
    status: varchar("status", { length: 16 }).default("pending").notNull(),
    attempts: integer("attempts").default(0).notNull(),
    nextAttemptAt: timestamp("next_attempt_at").defaultNow().notNull(),
    lastError: text("last_error"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("idx_push_outbox_dedupe").on(table.dedupeKey),
    index("idx_push_outbox_due").on(table.nextAttemptAt),
  ],
);
export type PushOutboxRow = typeof pushOutbox.$inferSelect;

export const pushReceipts = pgTable(
  "push_receipts",
  {
    /** Expo's ticket id, which the receipts endpoint is queried with. */
    ticketId: text("ticket_id").primaryKey(),
    outboxId: integer("outbox_id").notNull().references(() => pushOutbox.id, { onDelete: "cascade" }),
    /** Denormalised so a DeviceNotRegistered receipt can disable the right token. */
    token: text("token").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [index("idx_push_receipts_created").on(table.createdAt)],
);
export type PushReceiptRow = typeof pushReceipts.$inferSelect;

/**
 * Queued outbound email.
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THIS EXISTS
 *
 * Email had no queue at all. Every send was either an inline `await` on a request
 * path — a transfer whose response waited on a mail host — or a fire-and-forget
 * `void sendEmail(...).catch(() => {})`, which is worse: it means a KYC approval or
 * a debit alert is lost silently and permanently the moment the provider returns a
 * 429, with nothing anywhere recording that a customer was never told.
 *
 * Postgres-backed rather than Redis/BullMQ, which the brief offered. There is no
 * Redis in this stack, and adding one would make email delivery depend on a second
 * datastore that nothing else needs — a new way for notifications to fail, and a new
 * thing to provision per environment. `push_outbox` above already solved the same
 * problem the same way and has the operational history to show it works.
 *
 * Deliberately NOT used for support ticket correspondence, which stays a direct
 * send: that caller needs the provider's message id in the same breath to thread the
 * customer's eventual reply onto the right case, and a queue cannot return it.
 */
export const emailOutbox = pgTable(
  "email_outbox",
  {
    id: serial("id").primaryKey(),
    /**
     * Identifies the logical event, not the row.
     *
     * UNIQUE, so a replayed provider webhook, a retried handler or a double-tapped
     * request cannot mail the same customer twice. This is the only duplicate
     * protection that does not depend on a caller remembering to check — and email
     * is the channel where duplicates are most visible, because the customer keeps
     * both copies.
     */
    dedupeKey: text("dedupe_key").notNull(),
    /**
     * Nullable on purpose. Most rows belong to a customer, but operational mail —
     * float alerts, reconciliation breaks, SLA escalations — is addressed to a
     * mailbox that is not a user of the product. A NOT NULL column would force those
     * to invent a user id or bypass the queue.
     */
    userId: varchar("user_id").references(() => users.id, { onDelete: "cascade" }),
    toAddress: text("to_address").notNull(),
    subject: text("subject").notNull(),
    html: text("html").notNull(),
    /** Plain-text alternative, when the caller rendered one. */
    textBody: text("text_body"),
    /**
     * Sender identity, or null to resolve at SEND time.
     *
     * Null is the normal case, and resolving late is the point: if a deployment ships
     * with a wrong or unverified From, every queued row would otherwise replay the
     * broken value even after the operator fixed it. Set explicitly only by a caller
     * that needs a different identity from the transactional default.
     */
    fromAddress: text("from_address"),
    replyTo: text("reply_to"),
    /**
     * What kind of event this is — `kyc_approved`, `card_frozen`, `debit_alert`.
     *
     * Not used for routing. It exists so that "did we stop sending card emails?" is a
     * query rather than an inference from subject lines, and so a stuck category is
     * visible in the admin diagnostics.
     */
    category: varchar("category", { length: 48 }).notNull(),
    /** pending | sending | sent | abandoned | blocked */
    status: varchar("status", { length: 16 }).default("pending").notNull(),
    attempts: integer("attempts").default(0).notNull(),
    nextAttemptAt: timestamp("next_attempt_at").defaultNow().notNull(),
    lastError: text("last_error"),
    /** The provider's id for the delivered message. Diagnostics and support requests. */
    providerMessageId: text("provider_message_id"),
    /** When the provider accepted it. Acceptance is not delivery. */
    sentAt: timestamp("sent_at"),
    /** When a row was claimed by a worker, for detecting a pass that died mid-send. */
    claimedAt: timestamp("claimed_at"),
    /**
     * The `email_sends` row this delivers, for a campaign. NULL for everything else.
     *
     * ## Why the campaign reuses this queue instead of having its own
     *
     * This column is what lets one queue serve both. When it is set, the worker runs the
     * campaign-specific steps — re-check consent and suppression at delivery time, attach the
     * per-recipient unsubscribe token, count the outcome against the campaign — and when it is null
     * the row is an ordinary transactional email and none of that applies.
     *
     * A second queue for campaigns was the alternative and is a known mistake:
     * two schedulers competing for the same provider quota, two retry policies to keep in step, and
     * two places to get the suppression check right. Nullable and additive, so every existing row and
     * every existing caller is unaffected.
     *
     * No FK cascade to `email_sends` — deliberately `set null`. Deleting a campaign must not delete
     * the queue rows out from under a worker mid-drain; the row becomes an ordinary send that the
     * re-check will refuse for a missing send row, which is recorded rather than silent.
     */
    campaignSendId: integer("campaign_send_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("idx_email_outbox_dedupe").on(table.dedupeKey),
    index("idx_email_outbox_due").on(table.nextAttemptAt),
    index("idx_email_outbox_status").on(table.status),
    index("idx_email_outbox_campaign_send")
      .on(table.campaignSendId)
      .where(sql`campaign_send_id IS NOT NULL`),
  ],
);
export type EmailOutboxRow = typeof emailOutbox.$inferSelect;

// ── Email Broadcasts ─────────────────────────────────────────────────────────
/**
 * One admin-composed announcement, and what it did.
 *
 * ## Why the campaign is a row and not just a pile of outbox entries
 *
 * The outbox is per-RECIPIENT and gets pruned 30 days after a successful send
 * (`pruneSentEmailOutbox`). The questions asked about a broadcast are per-CAMPAIGN and are asked
 * much later than that: what did we tell customers, who chose the audience, how many were reached,
 * and — the one that matters in a complaint — was this person actually in it. A campaign that
 * exists only as expired outbox rows cannot answer any of them.
 *
 * ## Why the body is stored as the admin typed it
 *
 * `bodyText`, not HTML. The composer takes plain text and the server renders it, so this column is
 * the operator's actual input rather than a rendering of it. Storing HTML would mean the record of
 * what was said is entangled with how it looked, and re-rendering an old broadcast under a new
 * template would silently change the archive.
 */
export const emailBroadcasts = pgTable(
  "email_broadcasts",
  {
    id: serial("id").primaryKey(),
    subject: text("subject").notNull(),
    /** Plain text exactly as the admin typed it. Rendered to HTML at queue time. */
    bodyText: text("body_text").notNull(),
    /** The raw audience filter, for reproducing the query. */
    audienceFilter: text("audience_filter").notNull(),
    /**
     * The plain-English rendering of that filter, from `describeAudience`.
     *
     * Stored alongside the JSON rather than derived on read, because the description is what a
     * human answers "who received this?" with, and `describeAudience` may word things differently
     * in a year. The archive should say what the operator was shown when they pressed send.
     */
    audienceDescription: text("audience_description").notNull(),
    /** draft | queued | sent | failed */
    status: varchar("status", { length: 16 }).default("queued").notNull(),
    /**
     * How many recipients the audience resolved to, and how many were actually enqueued.
     *
     * Two numbers on purpose. They differ when a customer has opted out or has no usable address,
     * and the gap is the single most useful diagnostic this table holds: "I sent to 8,000 and 300
     * were skipped" is an answer, while one combined number invites the assumption that everybody
     * matched was mailed.
     */
    recipientCount: integer("recipient_count").default(0).notNull(),
    queuedCount: integer("queued_count").default(0).notNull(),
    skippedOptOutCount: integer("skipped_opt_out_count").default(0).notNull(),
    createdBy: varchar("created_by").references(() => users.id, { onDelete: "set null" }),
    /** Denormalised so the archive still names its author after an admin account is removed. */
    createdByEmail: text("created_by_email"),
    lastError: text("last_error"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    completedAt: timestamp("completed_at"),
  },
  (table) => [
    index("idx_email_broadcasts_created").on(table.createdAt),
    index("idx_email_broadcasts_status").on(table.status),
  ],
);
export type EmailBroadcastRow = typeof emailBroadcasts.$inferSelect;

// ── Email Module: consent ────────────────────────────────────────────────────
/**
 * A customer's decision about ONE optional email category.
 *
 * ## A row is a decision. No row is the default.
 *
 * There is deliberately no preference row per user per category at registration, and this is the
 * single most consequential choice in the email module. Four things follow from it:
 *
 *  1. **Registration cannot half-succeed.** There is no preference insert to fail. A signup that
 *     completed but left a customer with three of four preference rows would be invisible until
 *     the missing category was sent, and unpicking it means guessing what the customer wanted.
 *
 *  2. **A new category is live immediately for everyone.** Adding `tips` means every existing
 *     customer is subscribed the moment the code deploys, instead of nobody being subscribed until
 *     a backfill runs. A backfill that has not run yet looks exactly like a category nobody wants.
 *
 *  3. **A row is EVIDENCE.** In a pre-seeded table, `subscribed = false` written by a customer and
 *     `subscribed = false` written by a migration are the same bytes. Here, a row exists only
 *     because somebody made a choice, so `updated_at` is the date they made it — which is what a
 *     complaint about an unwanted email is actually answered with.
 *
 *  4. **The cost is the query.** Every audience must be an ANTI-JOIN:
 *     `NOT EXISTS (SELECT 1 FROM email_preferences WHERE user_id = u.id
 *                    AND category = $1 AND subscribed = false)`
 *     A plain join would return only customers who have a row, which is the opposite of the
 *     intended set — the audience would be exactly the people who engaged with preferences, and a
 *     brand-new product would mail nobody. `idx_email_preferences_optout` below is a PARTIAL index
 *     on `subscribed = false` so the anti-join reads only the rows that can exclude somebody.
 *
 * ## Why the CHECK is here and not only in code
 *
 * `category` admits the four optional categories and nothing else. If `('account_security', false)`
 * were storable, some path would eventually honour it and a customer would stop receiving
 * password-reset mail — an unsubscribe that behaves like a lockout. Application validation is one
 * forgotten call site away from that; a CHECK is not. The list is mirrored from
 * `email/categories.ts` and a test asserts the two agree.
 */
export const emailPreferences = pgTable(
  "email_preferences",
  {
    id: serial("id").primaryKey(),
    /**
     * FK to users, so a preference for a non-existent customer is a foreign-key violation.
     *
     * The API translates that violation into `unknown_user` rather than letting it surface as a
     * 500: writing a preference for an id that does not exist is a caller mistake, and a 500 tells
     * the caller nothing and pages somebody.
     */
    userId: varchar("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** One of the OPTIONAL categories. Required categories are rejected by the CHECK below. */
    category: varchar("category", { length: 32 }).notNull(),
    /**
     * The decision. `false` is an opt-out; `true` is an explicit opt-back-in.
     *
     * A `true` row is not redundant with having no row: it records that the customer deliberately
     * re-subscribed, and `updated_at` dates it.
     */
    subscribed: boolean("subscribed").notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    /**
     * The ON CONFLICT target for the upsert.
     *
     * Unique rather than merely indexed because it is what makes a double-click safe: two
     * simultaneous unsubscribes resolve to one row instead of two rows that disagree, and a later
     * reader has no way to pick between contradictory preferences.
     */
    uniqueIndex("idx_email_preferences_user_category").on(table.userId, table.category),
    /**
     * PARTIAL, on the opt-outs only.
     *
     * The anti-join asks one question — "is there a row here saying no?" — so the index only needs
     * the rows that can answer yes. Most rows in a mature table are opt-outs, but a `subscribed =
     * true` row is dead weight to this query, and excluding them keeps the index proportional to
     * the number of refusals rather than the number of interactions.
     */
    index("idx_email_preferences_optout")
      .on(table.userId, table.category)
      .where(sql`subscribed = false`),
    check(
      "email_preferences_category_is_optional",
      sql`category IN ('promotions', 'product_updates', 'newsletter', 'tips')`,
    ),
  ],
);
export type EmailPreferenceRow = typeof emailPreferences.$inferSelect;

// ── Email Module: suppression ────────────────────────────────────────────────
/**
 * An address PulsePay must not send to, whatever the customer's preferences say.
 *
 * ## Suppression is not consent, and it outranks consent
 *
 * Consent is what a customer wants. Suppression is what the ADDRESS can accept. They are different
 * facts about different subjects, and conflating them breaks both directions:
 *
 *  - A hard bounce means the mailbox does not exist. Continuing to send earns the sending domain a
 *    reputation problem, and that reputation delays OTPs and debit alerts for every other customer.
 *    So suppression applies to REQUIRED categories too — there is no contractual obligation that
 *    can be met by mailing an address that rejects us, and pretending otherwise just damages the
 *    channel everyone else depends on.
 *  - A spam complaint is a statement about all mail from us, not about one category.
 *
 * Keyed on the ADDRESS, not the user id, and deliberately: an address can be shared, can be
 * reassigned, and can bounce before it is ever attached to an account. A user-keyed table would
 * miss a bounce on an address that has since been changed, and would let a suppressed address
 * return by being attached to a second account.
 *
 * Rows are created automatically from provider webhooks (`bounce`, `complaint`), from a customer's
 * own unsubscribe where the provider reports one, and by hand (`manual`) for an address support has
 * been asked to stop mailing.
 */
export const emailSuppressions = pgTable(
  "email_suppressions",
  {
    id: serial("id").primaryKey(),
    /**
     * Stored lower-cased and trimmed by the writer.
     *
     * Normalisation is the writer's job rather than a generated column because every read is an
     * equality check against a normalised needle, and a case-sensitive miss here is a silent
     * failure — the send proceeds, which is the outcome this table exists to prevent.
     */
    email: text("email").notNull(),
    /** bounce | complaint | unsubscribe | manual */
    reason: varchar("reason", { length: 16 }).notNull(),
    /** Free-text provider detail (SMTP diagnostic, complaint feedback type). Never rendered as HTML. */
    detail: text("detail"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    /**
     * One row per address. The FIRST suppression wins and is not overwritten.
     *
     * A later `unsubscribe` must not overwrite an earlier `bounce`, because the two answer
     * different questions and the bounce is the one that explains why mail stopped arriving.
     */
    uniqueIndex("idx_email_suppressions_email").on(table.email),
    index("idx_email_suppressions_reason").on(table.reason),
    check(
      "email_suppressions_reason_known",
      sql`reason IN ('bounce', 'complaint', 'unsubscribe', 'manual')`,
    ),
  ],
);
export type EmailSuppressionRow = typeof emailSuppressions.$inferSelect;

// ── Email Module: campaigns ──────────────────────────────────────────────────
/**
 * One send: what was said, to which category, and what became of it.
 *
 * ## Why `scope` exists alongside a nullable `workspace_id`
 *
 * `workspace_id` is nullable so a platform-wide send can exist. But nullable alone cannot express
 * the difference between "this is deliberately platform-wide" and "this is a tenant send whose
 * workspace was never set", and those two must not be confused: a tenant query filtering
 * `workspace_id = $1` would silently stop returning a row that lost its workspace, and a
 * platform-wide send that was meant to be scoped to one tenant reaches everybody.
 *
 * So `scope` is an explicit discriminator and the CHECK ties the two columns together:
 *   scope = 'platform'  ⇒  workspace_id IS NULL
 *   scope = 'tenant'    ⇒  workspace_id IS NOT NULL
 *
 * A tenant send with no workspace is therefore UNREPRESENTABLE, and a platform row can never
 * appear in a `workspace_id = $1` result because it has no workspace to match.
 */
export const emailCampaigns = pgTable(
  "email_campaigns",
  {
    id: serial("id").primaryKey(),
    /** NULL for a platform-wide send. Required when `scope` is 'tenant'. */
    workspaceId: varchar("workspace_id", { length: 64 }),
    /** 'platform' | 'tenant'. See the CHECK below. */
    scope: varchar("scope", { length: 16 }).default("platform").notNull(),
    /**
     * Any category, optional or required — this column is NOT restricted to the optional four.
     *
     * A campaign in `account_security` is legitimate (a forced-password-reset notice), and the
     * consent rules are applied when the audience is resolved, not by restricting what a campaign
     * may be about. Restricting it here would make the contractual categories unsendable, which is
     * the opposite of what "required" means.
     */
    category: varchar("category", { length: 32 }).notNull(),
    subject: text("subject").notNull(),
    /**
     * The preheader — the grey text a mail client shows after the subject in an inbox list.
     *
     * Nullable, and null means "let the client show the start of the body", which is the default
     * behaviour and is often fine. It exists because when it is NOT set, the first thing a recipient
     * reads beside the subject is whatever the body opens with — and with a merge tag that is
     * literally "Hi Ada," which wastes the one line of preview an email gets.
     */
    preheader: text("preheader"),
    /**
     * Plain text as the operator typed it, INCLUDING any merge tags.
     *
     * Stored as the template rather than as rendered output. `{{first_name}}` is resolved per
     * recipient at delivery time, so this column is the message the operator actually wrote — the
     * archive would otherwise hold one arbitrary recipient's copy and no record of the template.
     */
    body: text("body").notNull(),
    /** draft | queued | sending | completed | failed */
    status: varchar("status", { length: 16 }).default("draft").notNull(),
    /**
     * Resolved when the campaign is created, then never recomputed.
     *
     * It is the number the operator was shown, so it must not drift afterwards. `sent_count` and
     * `failed_count` are what actually happened, and the gap between them and this is the useful
     * diagnostic — recomputing this would erase it.
     */
    recipientCount: integer("recipient_count").default(0).notNull(),
    /**
     * Incremented with `SET sent_count = sent_count + 1` in SQL, never read-modify-written.
     *
     * Read-modify-write in application code looks correct in isolation and loses increments under
     * concurrency: two delivery jobs read 5, both write 6, and one send vanishes from the record
     * while the customer still received it.
     */
    sentCount: integer("sent_count").default(0).notNull(),
    failedCount: integer("failed_count").default(0).notNull(),
    /**
     * UNIQUE. The idempotency key for campaign CREATION.
     *
     * Providers and queues both redeliver, and an operator double-clicking Send is the common case.
     * Supplied by the caller and derived from the composed content, so a resubmission of the same
     * draft returns the existing campaign instead of creating a second one that mails everybody
     * again.
     */
    idempotencyKey: text("idempotency_key").notNull(),
    createdBy: varchar("created_by").references(() => users.id, { onDelete: "set null" }),
    /** Denormalised so the archive still names its author after an admin account is removed. */
    createdByEmail: text("created_by_email"),
    lastError: text("last_error"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    /**
     * Set exactly once, by the last delivery job to finish.
     *
     * The completion claim is `WHERE completed_at IS NULL AND <all jobs accounted for>`, so
     * simultaneous finishers race on the UPDATE and exactly one wins. Checking in application code
     * would let several jobs all observe "the last one" and all fire the completion.
     */
    completedAt: timestamp("completed_at"),
  },
  (table) => [
    uniqueIndex("idx_email_campaigns_idempotency").on(table.idempotencyKey),
    index("idx_email_campaigns_created").on(table.createdAt),
    index("idx_email_campaigns_status").on(table.status),
    index("idx_email_campaigns_workspace").on(table.workspaceId),
    check(
      "email_campaigns_workspace_matches_scope",
      sql`(scope = 'platform' AND workspace_id IS NULL) OR (scope = 'tenant' AND workspace_id IS NOT NULL)`,
    ),
  ],
);
export type EmailCampaignRow = typeof emailCampaigns.$inferSelect;

// ── Email Module: per-recipient sends ────────────────────────────────────────
/**
 * One row per recipient per campaign — the record of who was actually mailed.
 *
 * ## Why this exists when `email_outbox` already holds a row per recipient
 *
 * The outbox is a QUEUE and is pruned 30 days after a successful send. This is the LEDGER, and the
 * questions asked of it come much later: was this person in that campaign, what address did we use,
 * which token did we give them. A campaign that exists only as expired outbox rows cannot answer
 * any of them, and "was I in this send?" is the first question a complaint asks.
 *
 * It is also what makes the per-recipient unsubscribe token possible. The token has to be stable,
 * unique, and resolvable back to one person and one campaign — that is a row, not a header.
 */
export const emailSends = pgTable(
  "email_sends",
  {
    id: serial("id").primaryKey(),
    campaignId: integer("campaign_id")
      .notNull()
      .references(() => emailCampaigns.id, { onDelete: "cascade" }),
    /**
     * Nullable, because a campaign may be addressed to an operational mailbox that is not a user.
     * When present it is the customer, and cascades with them.
     */
    userId: varchar("user_id").references(() => users.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    providerMessageId: text("provider_message_id"),
    /**
     * UNIQUE, and unique PER RECIPIENT rather than per campaign.
     *
     * A token shared across a campaign would let anyone holding one unsubscribe anybody — the
     * token is the only credential in a one-click unsubscribe, because the whole point is that it
     * works without a session. Generated from a CSPRNG, never from the user id or a counter.
     */
    unsubscribeToken: text("unsubscribe_token").notNull(),
    /**
     * The recipient's name AS AT FAN-OUT, for resolving merge tags.
     *
     * Denormalised deliberately. Two reasons: the delivery job would otherwise need a second query per
     * recipient purely to say "Hi Ada", and — more usefully — this is the name the campaign was
     * addressed to, which is what a later question about a specific email is actually about. It is
     * refreshed from `users` at delivery time when the row still exists, so a corrected spelling is
     * honoured; this is the fallback and the record.
     */
    firstName: varchar("first_name"),
    lastName: varchar("last_name"),
    /** queued | sent | failed | suppressed | unsubscribed */
    status: varchar("status", { length: 16 }).default("queued").notNull(),
    /** Why a send did not happen, for the rows whose status is not `sent`. */
    skipReason: text("skip_reason"),
    sentAt: timestamp("sent_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("idx_email_sends_token").on(table.unsubscribeToken),
    /**
     * One row per person per campaign. The fan-out's idempotency guarantee.
     *
     * A re-run of a fan-out that died halfway conflicts on this and does nothing for the recipients
     * it already enqueued, so finishing a partial campaign is safe and needs no bookkeeping about
     * where it stopped.
     */
    uniqueIndex("idx_email_sends_campaign_user").on(table.campaignId, table.userId),
    index("idx_email_sends_campaign").on(table.campaignId),
    index("idx_email_sends_email").on(table.email),
  ],
);
export type EmailSendRow = typeof emailSends.$inferSelect;

// ── Email Module: delivery events ────────────────────────────────────────────
/**
 * What the provider told us happened to one send.
 *
 * Append-only. An `open` is not a correction of a `delivered`; both are true and both are dated,
 * so this is a log rather than a status column. Collapsing it into `email_sends.status` would lose
 * the sequence, and the sequence is what distinguishes "delivered then complained" from
 * "complained about an old message".
 *
 * `workspace_id` is denormalised from the campaign so a tenant-scoped read of events does not have
 * to join two tables to establish it belongs to them.
 */
export const emailEvents = pgTable(
  "email_events",
  {
    id: serial("id").primaryKey(),
    workspaceId: varchar("workspace_id", { length: 64 }),
    sendId: integer("send_id")
      .notNull()
      .references(() => emailSends.id, { onDelete: "cascade" }),
    /** open | click | bounce | complaint | delivered */
    eventType: varchar("event_type", { length: 16 }).notNull(),
    /** Provider payload detail — the clicked URL, the bounce diagnostic. Never rendered as HTML. */
    detail: text("detail"),
    /**
     * The provider's event id, when it supplies one. UNIQUE where present, so a redelivered
     * webhook does not append a second identical event and inflate an open count.
     */
    providerEventId: text("provider_event_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("idx_email_events_send").on(table.sendId),
    index("idx_email_events_type").on(table.eventType),
    index("idx_email_events_workspace").on(table.workspaceId),
    uniqueIndex("idx_email_events_provider_event")
      .on(table.providerEventId)
      .where(sql`provider_event_id IS NOT NULL`),
    check(
      "email_events_type_known",
      sql`event_type IN ('open', 'click', 'bounce', 'complaint', 'delivered')`,
    ),
  ],
);
export type EmailEventRow = typeof emailEvents.$inferSelect;

// ── Email Module: inbound ────────────────────────────────────────────────────
/**
 * Every inbound email received, and what it was threaded onto.
 *
 * ## Why the raw message is stored even when it threads cleanly
 *
 * Before this table, an inbound email that matched a ticket became a ticket message and the
 * original was discarded. That works until something does NOT match, at which point the customer's
 * message has been dropped and there is no record it ever arrived — "I emailed you last week" was
 * not answerable. Persisting first and threading second means an unmatched message is a visible
 * row in a log, not a silence.
 *
 * ## Threading is on RFC-5322 headers, with the reference as a fallback
 *
 * `message_id`, `in_reply_to` and `references` are the protocol's own threading mechanism and they
 * survive a customer editing the subject line. The existing `PP-XXXXXX` reference scan stays as a
 * fallback for a customer composing a fresh email that quotes their ticket number, but it must not
 * be the primary rule: a reference can appear in a forwarded quote of somebody else's mail.
 *
 * `references` is stored as the full header text rather than an array because it is a chain whose
 * ORDER carries meaning, and because storing it verbatim means a threading rule can be revised
 * later against the original evidence rather than against a parse of it.
 */
export const inboundEmails = pgTable(
  "inbound_emails",
  {
    id: serial("id").primaryKey(),
    workspaceId: varchar("workspace_id", { length: 64 }),
    /**
     * The RFC-5322 Message-ID of the inbound mail. UNIQUE where present.
     *
     * This is the idempotency key for ingestion: providers retry webhooks, and a retry must not
     * append a second copy of a customer's reply to their case. Nullable because a malformed
     * message genuinely may not carry one, and refusing those would drop real customer mail.
     */
    messageId: text("message_id"),
    inReplyTo: text("in_reply_to"),
    /** The full References header, verbatim. Space-separated Message-IDs, oldest first. */
    references: text("references"),
    fromAddress: text("from_address").notNull(),
    /** Stored as arrays: a message genuinely has several recipients and joining them loses that. */
    toAddresses: jsonb("to_addresses").$type<string[]>().default([]).notNull(),
    ccAddresses: jsonb("cc_addresses").$type<string[]>().default([]).notNull(),
    subject: text("subject"),
    /**
     * Both bodies nullable, and a NULL means the message genuinely had none.
     *
     * Never write a placeholder here. A row reading "(could not parse body)" is indistinguishable
     * from a customer who sent that text, and an operator reading the log cannot tell whether they
     * are looking at a parse failure or a real message. An empty body is shown as empty.
     */
    textBody: text("text_body"),
    htmlBody: text("html_body"),
    hasAttachments: boolean("has_attachments").default(false).notNull(),
    /** What this was threaded onto. Both NULL means unmatched, which is a valid outcome. */
    conversationId: varchar("conversation_id", { length: 64 }),
    ticketId: integer("ticket_id"),
    /**
     * How the thread was established, so the log can show WHY it matched.
     *
     * `in_reply_to` | `references` | `ticket_reference` | `none`. An operator debugging a
     * mis-threaded message needs the rule that fired, not just the result.
     */
    threadedBy: varchar("threaded_by", { length: 24 }),
    /** When threading finished. NULL means received but not yet processed. */
    processedAt: timestamp("processed_at"),
    /** Set when parsing or threading failed, so a broken message is visible rather than absent. */
    processingError: text("processing_error"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("idx_inbound_emails_message_id")
      .on(table.messageId)
      .where(sql`message_id IS NOT NULL`),
    index("idx_inbound_emails_created").on(table.createdAt),
    index("idx_inbound_emails_from").on(table.fromAddress),
    index("idx_inbound_emails_ticket").on(table.ticketId),
    index("idx_inbound_emails_workspace").on(table.workspaceId),
  ],
);
export type InboundEmailRow = typeof inboundEmails.$inferSelect;

// ── Temporary Invite Links ───────────────────────────────────────────────────
export const temporaryInvites = pgTable("temporary_invites", {
  id: serial("id").primaryKey(),
  token: text("token").notNull().unique(),
  recipientName: text("recipient_name").notNull(),
  isUsed: boolean("is_used").default(false).notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  deviceFingerprint: text("device_fingerprint"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});
export type TemporaryInvite = typeof temporaryInvites.$inferSelect;

// ── Types ─────────────────────────────────────────────────────────────────────
export type Wallet = typeof wallets.$inferSelect;
export type Transaction = typeof transactions.$inferSelect;
export type Subscription = typeof subscriptions.$inferSelect;
export type SubscriptionBillingAttempt = typeof subscriptionBillingAttempts.$inferSelect;
export type VirtualAccount = typeof virtualAccounts.$inferSelect;
export type BankTransfer = typeof bankTransfers.$inferSelect;
export type VirtualCard = typeof virtualCards.$inferSelect;
export type VaultSaving = typeof vaultSavings.$inferSelect;
export type PlatformRevenue = typeof platformRevenue.$inferSelect;
export type SupportMessage = typeof supportMessages.$inferSelect;
export type ChatRoom = typeof chatRooms.$inferSelect;
export type ChatMessage = typeof chatMessages.$inferSelect;
export type PasswordResetToken = typeof passwordResetTokens.$inferSelect;
export type BankControl = typeof bankControls.$inferSelect;
export type AppBanner = typeof appBanners.$inferSelect;
export type AdminAuditTrail = typeof adminAuditTrails.$inferSelect;
export type CardTransaction = typeof cardTransactions.$inferSelect;
export type CardSetting = typeof cardSettings.$inferSelect;

export const insertCardTransactionSchema = createInsertSchema(cardTransactions).omit({ id: true, createdAt: true });
export type InsertCardTransaction = z.infer<typeof insertCardTransactionSchema>;

export type InsertTransaction = z.infer<typeof insertTransactionSchema>;
export type InsertSubscription = z.infer<typeof insertSubscriptionSchema>;
export type InsertSupportMessage = z.infer<typeof insertSupportMessageSchema>;
export type InsertVault = z.infer<typeof insertVaultSchema>;

/**
 * LEGACY email-OTP storage. Superseded by `contactVerifications` below.
 *
 * Retained only so signups that were mid-flight when that table shipped can still
 * complete: `/api/auth/verify-otp` reads the new table first and falls back to
 * this one. Nothing writes here any more. Safe to drop once no rows remain.
 */
export const otpVerifications = pgTable(
  "otp_verifications",
  {
    id: serial("id").primaryKey(),
    email: text("email").notNull(),
    code: text("code").notNull(),
    createdAt: timestamp("created_at").defaultNow(),
    expiresAt: timestamp("expires_at").notNull(),
  },
  (t) => [index("idx_otp_verifications_email").on(t.email)]
);

/**
 * Contact-verification codes for email and phone.
 *
 * ## What was wrong with `otp_verifications`
 *
 * - **Codes were stored in plain text.** A database read — a backup, a support
 *   query, an injection — handed over live credentials for any pending account.
 * - **No attempt counter.** A wrong code returned 400 and left the row intact, so
 *   a code could be guessed indefinitely within its 5-minute life. The only brake
 *   was a 10-request/15-min limit scoped to the IP, not to the account.
 * - **Keyed by email string, not user id**, so it could not express a phone code
 *   at all, and could not be joined or cascaded.
 *
 * The pattern here is the one already used for the CBN device-reactivation OTP on
 * `users` (bcrypt hash + an attempts column) — applied properly and per channel.
 */
export const contactVerifications = pgTable(
  "contact_verifications",
  {
    id: serial("id").primaryKey(),
    userId: varchar("user_id").notNull(),
    /** EMAIL | PHONE — one live code per channel per user. */
    channel: varchar("channel").notNull(),
    /**
     * The address the code went to, kept so the UI can say "sent to 08•••1234"
     * and so a code is invalidated if the customer corrects a typo'd number.
     */
    destination: varchar("destination").notNull(),
    /** bcrypt hash. The plaintext code exists only in the email/SMS. */
    codeHash: varchar("code_hash").notNull(),
    attempts: integer("attempts").default(0).notNull(),
    expiresAt: timestamp("expires_at").notNull(),
    /** Set when the code is successfully used. A consumed code cannot be replayed. */
    consumedAt: timestamp("consumed_at"),
    createdAt: timestamp("created_at").defaultNow(),
  },
  (t) => [
    index("idx_contact_verifications_user_channel").on(t.userId, t.channel),
    index("idx_contact_verifications_expires").on(t.expiresAt),
  ]
);

// ── Admin Audit Log ──────────────────────────────────────────────────────────
// Every admin action is recorded here. Immutable — no UPDATE/DELETE allowed.
export const adminAuditLogs = pgTable("admin_audit_logs", {
  id: serial("id").primaryKey(),
  /**
   * A stable, globally unique handle for one audit line.
   *
   * `id` is a serial, which is fine inside one database and useless outside it: two environments
   * both have a row 41, so a log referenced in a regulator's correspondence or forwarded to an
   * external SIEM cannot be identified by it. A uuid can be quoted in a report and looked up years
   * later without ambiguity, which is the whole reason to reference a log line at all.
   *
   * Nullable only so the column could be added to a table that already had rows; every row written
   * from now on has one, and the migration backfills the existing ones.
   */
  logId: uuid("log_id").defaultRandom(),
  adminId: text("admin_id").notNull(),       // who did the action — the `users.id`
  /**
   * `PP-2026-0012` — the acting officer's staff ID, denormalised at write time.
   *
   * Copied in rather than joined for two reasons. The trail is immutable, so a line must stay true
   * even if the profile is later edited or the person leaves and their row is removed — a join would
   * silently turn a named action into an anonymous one. And it is the field a compliance export is
   * grouped by, so it has to be present without a join to a table that may be restricted.
   *
   * Nullable because rows written before staff IDs existed have none, and inventing one for them
   * would be fabricating evidence about who acted.
   */
  adminStaffId: text("admin_staff_id"),
  /** "Emmy Nice": the acting staff member's name, denormalised at write time like the staff ID. */
  adminName: text("admin_name"),
  adminEmail: text("admin_email").notNull(), // denormalised for fast display
  adminRole: text("admin_role").notNull(),   // SUPER_ADMIN | SUPPORT | FINANCE | CARD | COMPLIANCE
  action: text("action").notNull(),          // e.g. "SUSPEND_USER", "UPDATE_FEE", "SEND_NOTIFICATION"
  category: text("category").notNull(),      // USERS | TRANSACTIONS | CONTROLS | SECURITY | CHAT | CARDS
  targetId: text("target_id"),               // entity acted on (user ID, transaction ID, etc.)
  targetType: text("target_type"),           // "user" | "transaction" | "card" | "control"
  details: text("details"),                  // JSON string with before/after or context
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  createdAt: timestamp("created_at").defaultNow(),
});

export type AdminAuditLog = typeof adminAuditLogs.$inferSelect;
export type InsertAdminAuditLog = typeof adminAuditLogs.$inferInsert;

// ── Admin Profiles ───────────────────────────────────────────────────────────
/**
 * The staffing record behind an admin account.
 *
 * ## Why a separate table and not more columns on `users`
 *
 * Admin privilege lives on `users` as six booleans, and that stays where it is — this table is
 * about IDENTITY, not permission. Three reasons it is not simply five more columns there:
 *
 *   - `users` is the customer table. Every customer row would carry five permanently-null admin
 *     columns, and `NOT NULL` on any of them would be impossible.
 *   - An admin's corporate name is not their customer profile name. `users.firstName` is what the
 *     person is called in the app and they can edit it; `fullName` here is the staffing record an
 *     audit line resolves to, and it is not theirs to change.
 *   - "Is this a registered admin with a staff ID?" becomes one row lookup instead of a test over
 *     five nullable columns, which is what the audit writer and the admin gate both need.
 *
 * ## What is authoritative here and what is not
 *
 * `status` is authoritative for CONSOLE ACCESS and is enforced in the admin gate. It is deliberately
 * not the same switch as `users.isSuspended`: an admin is also a customer in this model, so using
 * that flag to revoke console access would freeze the person's own wallet as a side effect of an HR
 * decision.
 *
 * Privilege is still `users.isAdmin` and friends. This table does not grant anything, and a row here
 * for somebody whose flags are all false gives them no access — which is what makes it safe to
 * backfill and to keep after an admin is demoted, so their staff ID keeps resolving in old audit
 * rows for as long as those rows exist. That is the whole point of an immutable trail.
 */
export const adminProfiles = pgTable("admin_profiles", {
  id: serial("id").primaryKey(),
  /**
   * `PP0234`. Unique for ever, and never reissued — an immutable audit row from three years ago
   * still names this officer by it. See api-server/src/admin/staffId.ts for the format.
   */
  staffId: text("staff_id").notNull(),
  /**
   * Ids this officer used to hold, oldest first.
   *
   * Populated by the change from `PP-YYYY-NNNN` to `PP0234`. It exists for two reasons, and both
   * matter more than the column's size suggests:
   *
   *   - `admin_audit_logs` is append-only and UPDATE-blocked by a trigger, so rows written under an
   *     old id still carry it. Those rows are evidence — they name the officer who acted at the time
   *     they acted — and rewriting them to match a later cosmetic decision would be editing an audit
   *     trail. This is what lets such a row still resolve to a person.
   *   - allocation reads it, so a retired id is never handed to somebody new. Without that, two
   *     officers could end up behind one identity in a table that cannot be corrected.
   */
  previousStaffIds: jsonb("previous_staff_ids").$type<string[]>().notNull().default([]),
  /** The `users` row this record belongs to. One profile per admin. */
  userId: varchar("user_id").notNull().references(() => users.id),
  /** The staffing name an audit line resolves to. Not the customer-editable profile name. */
  fullName: text("full_name").notNull(),
  /** Work address the account was issued to. Kept even if the login email later changes. */
  corporateEmail: text("corporate_email").notNull(),
  /** Closed list — see ADMIN_DEPARTMENTS. Free text makes a compliance export un-groupable. */
  department: text("department").notNull(),
  /** ACTIVE | SUSPENDED. Console access, enforced in the admin gate. */
  status: text("status").notNull().default("ACTIVE"),
  /**
   * The role recorded at issue, as a readable string (`SUPER_ADMIN`, `COMPLIANCE`, …).
   *
   * A snapshot for the staffing record, NOT the permission check — that reads the booleans on
   * `users` every request. Two sources of truth for authority is how somebody keeps access after
   * being demoted, so this one is deliberately advisory and is refreshed when the role changes.
   */
  roleId: text("role_id").notNull(),
  /** The staff ID of the admin who created this record, when one did. Null for backfill. */
  createdByStaffId: text("created_by_staff_id"),
  /**
   * ── WHEN THIS NAME STOPPED BEING ITS OWNER'S TO CHANGE ──────────────────────
   *
   * Null means the account has never signed in, so the name typed on the invite-acceptance form is
   * still correctable by the person who typed it — a misspelling caught in the first minute should not
   * need a super admin. Set means it is fixed, and a change goes through
   * `admin_name_change_requests` for a super admin to approve.
   *
   * Stamped at FIRST SIGN-IN rather than at acceptance, for exactly that reason.
   *
   * This column exists because `PATCH /api/auth/profile` used to read
   * `nameEditAllowed = callerIsAdmin || currentUser.allowNameEdit` — every control built around a name
   * applied to customers and was waived for the people whose names appear in the audit trail. An audit
   * line reading "Approved by Chidi Okonkwo" is worth exactly as much as the stability of that name.
   *
   * Existing profiles were backfilled to `now()` rather than left null: leaving them null would have
   * unlocked every current staff member exactly once, which is the opposite of shipping a lock.
   */
  nameLockedAt: timestamp("name_locked_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => [
  // One staff ID, for ever. The audit trail's ability to name one officer depends on this.
  uniqueIndex("admin_profiles_staff_id_idx").on(t.staffId),
  // One profile per admin, so "the acting officer's staff ID" has a single answer.
  uniqueIndex("admin_profiles_user_id_idx").on(t.userId),
  index("admin_profiles_status_idx").on(t.status),
  index("admin_profiles_department_idx").on(t.department),
]);

export type AdminProfile = typeof adminProfiles.$inferSelect;
export type InsertAdminProfile = typeof adminProfiles.$inferInsert;

/**
 * A staff member asking for their own name to be corrected, for a super admin to decide.
 *
 * ## Why this exists
 *
 * Because until now they did not have to ask. `PATCH /api/auth/profile` carried the expression
 * `nameEditAllowed = callerIsAdmin || currentUser.allowNameEdit`, under a comment reading "Admin
 * editing their own profile: name always allowed" — so every control built around a name applied to
 * customers and was waived for the people whose names appear in the audit trail. An audit line reading
 * "Approved by Chidi Okonkwo" is worth exactly as much as the stability of that name.
 *
 * With that exemption removed, a staff member with a genuinely wrong name — misspelled at invite time,
 * or legally changed — needs a route that is not "ask an engineer to run an UPDATE". This is it.
 *
 * ## Why not `profile_change_requests`
 *
 * Three reasons, in `migrate_admin_name_requests.ts` in full. The short version: its reviewer is a
 * COMPLIANCE admin (so staff would be reviewed by their own colleagues, in a table with no
 * requester-is-not-reviewer check); `approvedPatch` writes only `users.*` and knows nothing about
 * `admin_profiles.full_name`, so approving through it would leave the audit name and the profile name
 * disagreeing; and its one-in-flight index is per user, so a pending staff correction would block the
 * same person's personal customer request for reasons no screen could explain.
 *
 * Its SHAPE is copied faithfully. Only the table and the reviewer's gate differ.
 *
 * ## Deliberately name-only
 *
 * There is no department or role request here. Those are ASSIGNMENTS, not corrections — a staff member
 * is not the authority on which department they belong to the way they are the authority on their own
 * name. Both are already super-admin-only, and a request channel for them would just be a channel for
 * asking to be promoted.
 */
export const adminNameChangeRequests = pgTable("admin_name_change_requests", {
  id: serial("id").primaryKey(),
  /** No FK, matching `profile_change_requests`: a request is history and outlives the account. */
  userId: varchar("user_id").notNull(),
  /** Their staff id when they asked, so the row is legible without a join. */
  staffId: text("staff_id"),
  /**
   * What they say it should be.
   *
   * Read from HERE on approval, never from the reviewer's request body — the rule that stops a
   * reviewer approving one name and applying another.
   */
  requestedFullName: text("requested_full_name").notNull(),
  /**
   * What it was when they asked.
   *
   * Recorded rather than re-derived at approval time. A review is a decision about one specific
   * change, and a "from" value that moves underneath it is not a change anybody approved.
   */
  previousFullName: text("previous_full_name").notNull(),
  /** Required: a wrong staff name is either a typo or a legal change, and those need different care. */
  reason: text("reason").notNull(),
  status: text("status").notNull().default("PENDING"),
  reviewNote: text("review_note"),
  reviewedBy: varchar("reviewed_by"),
  reviewedAt: timestamp("reviewed_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => [
  /*
   * One in flight per staff member. Partial, so decided requests accumulate as history — without it a
   * reviewer facing five requests would have to work out which is current, and approving two would
   * apply two names in an order nobody chose.
   */
  uniqueIndex("admin_name_request_one_pending_idx")
    .on(t.userId)
    .where(sql`status = 'PENDING'`),
  index("admin_name_request_queue_idx").on(t.createdAt),
]);

export type AdminNameChangeRequest = typeof adminNameChangeRequests.$inferSelect;

// ── Admin Pricing Tiers ──────────────────────────────────────────────────────
// Admin controls two fee rates per transfer amount range:
//   standard_fee : full price (gateway cost + PulsePay margin)
//   token_fee    : break-even price (gateway + stamp duty; zero margin)
// Users with free_transfer_tokens > 0 get the token_fee automatically.
export const adminPricingTiers = pgTable("admin_pricing_tiers", {
  id: serial("id").primaryKey(),
  label: text("label").notNull(),                                             // e.g. "Nano Transfer"
  minAmount: numeric("min_amount", { precision: 10, scale: 2 }).notNull(),   // NGN lower bound
  maxAmount: numeric("max_amount", { precision: 10, scale: 2 }),             // null = unlimited
  standardFee: numeric("standard_fee", { precision: 10, scale: 2 }).notNull(), // full fee (NGN)
  tokenFee: numeric("token_fee", { precision: 10, scale: 2 }).notNull(),     // break-even fee (NGN)
  isActive: boolean("is_active").default(true).notNull(),
  sortOrder: integer("sort_order").default(0).notNull(),
  updatedAt: timestamp("updated_at").defaultNow(),
  updatedBy: text("updated_by"),
});

export type AdminPricingTier = typeof adminPricingTiers.$inferSelect;
export type InsertAdminPricingTier = typeof adminPricingTiers.$inferInsert;

// ── Referrals ─────────────────────────────────────────────────────────────────
// Tracks referrer → referee relationships and the CASH reward owed to each side.
//
// Lifecycle (see artifacts/api-server/src/referral.ts for the state machine):
//
//   pending  → relationship logged at signup, milestone not yet met.
//   earned   → milestone met (BVN verified AND a completed credit ≥ threshold).
//              The amount owed to each side is FROZEN onto the row here, and
//              NO money has moved. This is the first half of the two-step payout.
//   paid     → both wallets credited, one ledger row written per side.
//   rejected → an operator declined it; nothing was paid, reason recorded.
//
//   completed → LEGACY TERMINAL STATUS. Rows carrying it were settled under the
//              old scheme, which awarded `tokens_awarded` free-transfer tokens to
//              the referrer only and paid no cash at all. They are deliberately
//              NOT migrated to `earned`: those referrers already received the
//              reward that was promised at the time, and rewriting them would
//              retroactively owe every historical referral ₦500 of real money.
//              The engine treats `completed` as settled and never writes it again.
//
// Unique constraint on referee_id ensures one referral per user (cannot be referred twice).
export const referrals = pgTable(
  "referrals",
  {
    id: serial("id").primaryKey(),
    referrerId: text("referrer_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    refereeId: text("referee_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    status: text("status").default("pending").notNull(),  // pending | earned | paid | rejected | completed (legacy)
    // Set when the milestone was met, under either scheme.
    completedAt: timestamp("completed_at"),
    // Legacy token award. Retained so historical rows stay auditable and so the
    // separate free-transfer-token feature (pricing.ts) is untouched; the cash
    // reward path never writes it.
    tokensAwarded: integer("tokens_awarded").default(0).notNull(),
    createdAt: timestamp("created_at").defaultNow(),

    // ── Cash reward accounting (per side) ────────────────────────────────────
    // Frozen at `earned` time from the operator-configured control, so that
    // changing the control later never silently re-prices a reward that has
    // already been promised, and so the payout amount can never come from a
    // client request.
    referrerRewardNgn: numeric("referrer_reward_ngn", { precision: 12, scale: 2 }).default("0.00").notNull(),
    refereeRewardNgn: numeric("referee_reward_ngn", { precision: 12, scale: 2 }).default("0.00").notNull(),
    earnedAt: timestamp("earned_at"),

    // ── Two-step payout audit ───────────────────────────────────────────────
    approvedAt: timestamp("approved_at"),
    approvedBy: text("approved_by"),        // admin user id, or "system:auto_payout"
    paidAt: timestamp("paid_at"),
    rejectedAt: timestamp("rejected_at"),
    rejectedBy: text("rejected_by"),
    rejectionReason: text("rejection_reason"),
    // The ledger rows written for each side, so a payout can be traced to the
    // customer's statement without guessing.
    referrerTransactionId: integer("referrer_transaction_id"),
    refereeTransactionId: integer("referee_transaction_id"),
  },
  (t) => [uniqueIndex("referrals_referee_unique").on(t.refereeId)]
);

export type Referral = typeof referrals.$inferSelect;

// ── Guest/Pre-login Chat Messages ────────────────────────────────────────────
// Messages from users who are NOT logged in (support page visible to all)
export const guestSupportMessages = pgTable("guest_support_messages", {
  id: serial("id").primaryKey(),
  sessionId: text("session_id").notNull(),   // browser session identifier
  guestName: text("guest_name").notNull().default("Guest"),
  guestEmail: text("guest_email"),           // optional email they provide
  message: text("message").notNull(),
  isAdminReply: boolean("is_admin_reply").default(false).notNull(),
  adminId: text("admin_id"),                 // set when admin replies
  isRead: boolean("is_read").default(false).notNull(),
  createdAt: timestamp("created_at").defaultNow(),
});

export type GuestSupportMessage = typeof guestSupportMessages.$inferSelect;

// ── Compliance Audit Logs (append-only, enforced in the database) ────────────
// Every webhook event, manual override, and limit trigger writes a row here.
//
// This comment used to claim a "Postgres DENY_AUDIT_MUTATION rule applied at
// boot", and compliance.ts claimed the table was "immutable — Postgres rule
// blocks mutations". Neither was true: `DENY_AUDIT_MUTATION` appeared nowhere in
// the codebase except that comment, no rule or trigger was ever created, and the
// table was freely UPDATE-able and DELETE-able. A regulatory audit log that only
// claims to be tamper-evident is worse than one that makes no claim, because it
// is trusted.
//
// Immutability is now actually enforced by a BEFORE UPDATE OR DELETE trigger
// installed by runFraudMigration() (server/migrate_fraud.ts), which raises an
// exception. Triggers are used rather than rules because rules rewrite queries in
// ways that are easy to get subtly wrong.
/**
 * Restrictions and tier changes PulsePay applied locally, and what the provider did
 * about them.
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THIS EXISTS
 *
 * PulsePay and 9PSB both hold an opinion about what an account may do, and until now
 * only one of them was written down. An admin lowering a tier or applying Post No
 * Debit took effect here immediately while 9PSB carried on enforcing whatever it
 * still believed — and nothing recorded that the two had diverged, so the question
 * "is this restriction actually in force at the bank?" had no answer.
 *
 * That gap is not closable by calling an API, because for two of the three cases
 * there is no API to call: 9PSB exposes `wallet_upgrade` (submit a KYC package and
 * wait for their review) and `change_wallet_status` (suspend the whole wallet), and
 * nothing at all for a downgrade or a custom limit. So this table's primary job is
 * NOT to be a retry queue — it is to be the record that a local control was applied,
 * whether the provider was told, and if not, why not.
 *
 * ── WHY NOT `compliance_audit_logs` ──────────────────────────────────────────
 *
 * That table is append-only, enforced by a BEFORE UPDATE OR DELETE trigger, which is
 * exactly right for an audit record and exactly wrong for a work queue: a row here
 * has to move from `pending` to `synced` or `failed`, and accrue attempts. The two
 * are complementary — a PND application writes an immutable audit row AND a mutable
 * sync row.
 */
/**
 * High-value transaction flags.
 * ─────────────────────────────────────────────────────────────────────────────
 * A record that an account crossed a monitoring threshold, and what an officer decided
 * about it.
 *
 * ── WHY NOT `fraud_alerts` ───────────────────────────────────────────────────
 *
 * `fraud_alerts` is append-only, enforced by a BEFORE UPDATE OR DELETE trigger, and it
 * holds a RULE ENGINE's verdict — a score, the rule codes that fired, a decision to allow
 * or block. A high-value flag is neither: it asserts nothing is wrong. Most of these rows
 * are a customer legitimately using the allowance their tier grants them, and the review
 * question is "has somebody looked at this?" rather than "was this fraud?".
 *
 * Reusing that table would also mean the review state could not be updated at all, because
 * the trigger forbids it — every "mark reviewed" would have to be an insert into a second
 * table, for a workflow whose whole content is a mutable acknowledgement.
 */
/**
 * A Tier 3 customer asking for Premium VIP limits, and the admin decision on it.
 *
 * ## Why a table rather than more columns on `users`
 *
 * The GRANT lives on `users` (`premium_vip_*`) because the money path has to read it on
 * every debit and a join per transfer is not worth it. The REQUEST lives here because it
 * is a document plus a decision with a history: a customer can be rejected, reapply, and
 * be approved, and the earlier submission is the evidence for why the ceiling was raised.
 * Flattening both onto `users` would overwrite that trail on every reapplication.
 *
 * Modelled on `high_value_flags` above, which is the same shape: per-user rows, a mutable
 * review state, and a partial unique index that permits one open item at a time.
 *
 * ## Why the document key is NOT `users.kyc_doc_path`
 *
 * That column is the Tier 3 proof of address, and `GET /api/kyc/docs/:token` re-binds its
 * signed token against exactly that column before streaming. Reusing it would mean a token
 * minted for one document could redeem the other, and — worse — a Premium VIP upload would
 * overwrite the address proof the Tier 3 approval was based on. `profile_change_requests`
 * keeps its own `document_key` for the same reason.
 */
export const limitUpgradeRequests = pgTable(
  "limit_upgrade_requests",
  {
    id: serial("id").primaryKey(),
    userId: varchar("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    /** PENDING_VIP_REVIEW | APPROVED | REJECTED. Text, per the no-pgEnum convention. */
    status: text("status").default("PENDING_VIP_REVIEW").notNull(),
    /** Storage key of the proof of address. Never a URL — see StorageService. */
    documentKey: text("document_key").notNull(),
    /** High-Volume Trading | Salary/Executive | Investments | Personal Business. */
    incomeSource: text("income_source").notNull(),
    /** The declared band: 5M_10M | 10M_20M | 20M_PLUS. */
    expectedMonthlyVolume: text("expected_monthly_volume").notNull(),
    /** Residential or business address, as typed. Verified against the document by a human. */
    address: text("address").notNull(),
    submittedAt: timestamp("submitted_at").defaultNow().notNull(),
    reviewedBy: text("reviewed_by"),
    reviewedAt: timestamp("reviewed_at"),
    rejectionReason: text("rejection_reason"),
    /** What was actually granted, frozen at approval, so a later policy change is visible. */
    grantedDailyNgn: numeric("granted_daily_ngn", { precision: 14, scale: 2 }),
    grantedPerTxnNgn: numeric("granted_per_txn_ngn", { precision: 14, scale: 2 }),
    grantedBalanceUncapped: boolean("granted_balance_uncapped").default(false).notNull(),
  },
  (t) => ({
    /** The review queue. */
    statusIdx: index("limit_upgrade_requests_status_idx").on(t.status, t.submittedAt),
    userIdx: index("limit_upgrade_requests_user_idx").on(t.userId, t.submittedAt),
    /*
     * At most ONE open request per customer.
     *
     * This partial unique index is what `submitLimitUpgradeRequest` relies on: it inserts and
     * catches the 23505 to answer ALREADY_PENDING, rather than reading-then-inserting (which races).
     * It existed only in `migrate_limit_upgrade.ts` and was MISSING here — so an environment built
     * from `drizzle push` rather than the migration silently lost the guarantee and allowed
     * unlimited duplicate pending requests. Declared here so both paths produce the same schema, the
     * same reason the CHECK constraints on other tables are duplicated in both places.
     */
    oneOpenIdx: uniqueIndex("limit_upgrade_requests_one_open_idx")
      .on(t.userId)
      .where(sql`status = 'PENDING_VIP_REVIEW'`),
  }),
);

export const highValueFlags = pgTable(
  "high_value_flags",
  {
    id: serial("id").primaryKey(),
    userId: varchar("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    /** `naira_single` | `naira_daily` | `naira_monthly` | `usd_single` | `usd_monthly` */
    trigger: varchar("trigger", { length: 32 }).notNull(),
    /** `NGN` or `USD`. The amounts below are in this currency, never converted. */
    currency: varchar("currency", { length: 8 }).notNull(),
    /** What was measured — the single amount, or the cumulative total for the window. */
    observedAmount: numeric("observed_amount", { precision: 18, scale: 2 }).notNull(),
    /** The threshold that was crossed, snapshotted. */
    thresholdAmount: numeric("threshold_amount", { precision: 18, scale: 2 }).notNull(),
    /** The customer's KYC tier when it fired, for context on review. */
    kycTier: integer("kyc_tier"),
    /**
     * True when the observed amount was still within the customer's OWN tier limit.
     *
     * The single most useful column here, because of how the shipped thresholds are set:
     * ₦100,000 single and ₦200,000 daily are exactly Tier 2's limits, so a compliant Tier 2
     * customer using their full allowance trips this every day. Without this flag those rows
     * are indistinguishable from genuinely unusual activity and the queue becomes noise; with
     * it, an officer can filter to "crossed the threshold AND exceeded what their tier
     * normally allows" in one click.
     */
    atTierCeiling: boolean("at_tier_ceiling").notNull().default(false),
    /** open | reviewed */
    status: varchar("status", { length: 16 }).notNull().default("open"),
    reviewedBy: text("reviewed_by"),
    reviewedAt: timestamp("reviewed_at"),
    reviewNote: text("review_note"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => [
    index("high_value_flags_status_idx").on(table.status, table.createdAt),
    index("high_value_flags_user_idx").on(table.userId, table.createdAt),
    /*
     * One open flag per user per trigger.
     *
     * Without this, a cumulative threshold re-fires on every transaction once it is crossed:
     * a customer ₦10 over their 30-day limit would generate a flag per payment for the rest
     * of the month. Partial on `status = 'open'` so that a NEW flag can be raised after an
     * officer has reviewed and closed the previous one — which is the signal that matters,
     * because it means the behaviour continued after somebody looked.
     */
    uniqueIndex("high_value_flags_open_unique")
      .on(table.userId, table.trigger)
      .where(sql`${table.status} = 'open'`),
  ],
);
export type HighValueFlag = typeof highValueFlags.$inferSelect;

export const complianceSyncLogs = pgTable(
  "compliance_sync_logs",
  {
    id: serial("id").primaryKey(),
    userId: varchar("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    /** `psb` for 9PSB, `swerv` for the card issuer. Never a hardcoded vendor name in logic. */
    provider: varchar("provider", { length: 32 }).notNull(),
    /**
     * What we are trying to make true at the provider.
     *
     * `tier_sync` — align the provider's tier with ours.
     * `pnd_apply` / `pnd_lift` — Post No Debit on the provider's account.
     * `restriction_apply` / `restriction_lift` — any other account-level restriction.
     */
    operation: varchar("operation", { length: 32 }).notNull(),
    /**
     * Free-form detail of the intent — the target tier, the reason, the account
     * number. JSON so a new operation does not need a migration.
     *
     * MUST NOT contain BVN, NIN, document images or any other KYC payload. The
     * provider call rebuilds those from `users` at send time, exactly as
     * `card_kyc_sync` does, so that this table never becomes a second copy of
     * identity data with its own retention problem.
     */
    detail: jsonb("detail").notNull().default({}),
    /**
     * pending    — queued, not yet attempted
     * synced     — the provider accepted it
     * failed     — attempts exhausted; needs a human
     * skipped    — deliberately not sent, and `lastError` says why
     * unsupported — the provider has no endpoint for this at all
     *
     * `unsupported` is distinct from `skipped` on purpose. `skipped` means "we chose
     * not to send this one"; `unsupported` means "no amount of retrying will ever
     * work, and a human must act at the provider by hand". Collapsing them would hide
     * the only category that requires someone to pick up a phone.
     */
    status: varchar("status", { length: 16 }).notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at").notNull().defaultNow(),
    lastError: text("last_error"),
    /** Who or what initiated it: an admin id, or `SYSTEM`. */
    actorId: text("actor_id").notNull(),
    syncedAt: timestamp("synced_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [
    // The worker's claim query.
    index("compliance_sync_logs_due_idx").on(table.status, table.nextAttemptAt),
    // "Everything we have ever tried for this customer", which is the compliance view.
    index("compliance_sync_logs_user_idx").on(table.userId, table.createdAt),
    /*
     * Deliberately NOT unique on (user_id, provider, operation).
     *
     * `card_kyc_sync` is unique on (user_id, provider, tier) because a tier is reached
     * once. PND is applied and lifted repeatedly over an account's life, and each of
     * those is a separate event that compliance must be able to see in sequence. A
     * unique constraint would silently discard the second application — which is the
     * one that matters, because it means the first lift was wrong.
     */
  ],
);
export type ComplianceSyncLog = typeof complianceSyncLogs.$inferSelect;

export const complianceAuditLogs = pgTable("compliance_audit_logs", {
  id: serial("id").primaryKey(),
  timestamp: timestamp("timestamp").defaultNow().notNull(),
  actorId: text("actor_id").notNull(),           // userId, adminId, or 'SYSTEM'
  actionType: text("action_type").notNull(),      // WEBHOOK_RECEIVED | MANUAL_OVERRIDE | LIMIT_TRIGGER | AUTO_BLOCK_TRIGGERED | VERIFICATION_FAILURE
  provider: text("provider").notNull(),           // PSB | FLUTTERWAVE | CARD_PROVIDER | SYSTEM
  payload: text("payload").notNull(),             // JSON string (full event context)
  severity: text("severity").notNull().default("INFO"), // INFO | WARNING | CRITICAL
});
export type ComplianceAuditLog = typeof complianceAuditLogs.$inferSelect;

// ── Fraud / transaction-risk alerts (append-only) ────────────────────────────
//
// One row per assessed money movement that scored at or above the review
// threshold. This is the DETECTION record and is never modified: what the engine
// saw at the moment of the decision is exactly what an investigator or regulator
// must be able to read back later. Admin decisions are separate rows in
// fraud_alert_reviews, so the current state of an alert is derived from its
// latest review rather than by overwriting the detection.
//
// Enforced append-only by a database trigger, not by convention.
export const fraudAlerts = pgTable("fraud_alerts", {
  id: serial("id").primaryKey(),
  userId: varchar("user_id").notNull(),
  walletId: integer("wallet_id"),
  /** What the customer was trying to do, e.g. transfer.external, card.fund. */
  action: text("action").notNull(),
  amount: numeric("amount", { precision: 12, scale: 2 }),
  /** Masked destination (account number / recipient), never a full PAN. */
  counterparty: text("counterparty"),
  /** JSON array of rule codes that fired. */
  ruleCodes: text("rule_codes").notNull(),
  /** 0–100. Higher is riskier. */
  score: integer("score").notNull(),
  /** ALLOW | REVIEW | BLOCK — what the engine decided at the time. */
  decision: text("decision").notNull(),
  /**
   * JSON of the computed signal values behind the score. This is the evidence:
   * without it an alert is an unfalsifiable accusation, and a reviewer cannot
   * tell a real pattern from a threshold that was simply too low.
   */
  signals: text("signals").notNull(),
  ipAddress: text("ip_address"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({
  userIdx: index("fraud_alerts_user_idx").on(t.userId),
  createdIdx: index("fraud_alerts_created_idx").on(t.createdAt),
  decisionIdx: index("fraud_alerts_decision_idx").on(t.decision),
}));
export type FraudAlert = typeof fraudAlerts.$inferSelect;

// ── Fraud alert reviews (append-only) ────────────────────────────────────────
// An admin's decision about an alert. Append-only for the same reason as the
// alert itself: "who cleared this, when, and on what basis" must survive a
// later change of mind. The newest row for an alert is its current disposition.
export const fraudAlertReviews = pgTable("fraud_alert_reviews", {
  id: serial("id").primaryKey(),
  alertId: integer("alert_id").notNull(),
  adminId: text("admin_id").notNull(),
  /** CONFIRMED_FRAUD | FALSE_POSITIVE | ESCALATED | MONITORING */
  outcome: text("outcome").notNull(),
  /** NONE | BLOCK_USER | UNBLOCK_USER | RESTRICT | CONTACT_CUSTOMER */
  actionTaken: text("action_taken").notNull().default("NONE"),
  note: text("note"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({
  alertIdx: index("fraud_alert_reviews_alert_idx").on(t.alertId),
}));
export type FraudAlertReview = typeof fraudAlertReviews.$inferSelect;

// ── Business (KYB) verification ──────────────────────────────────────────────
//
// A business account has no PulsePay balance or spend ceiling, which makes the
// approval decision the most consequential one in the product. The shape here
// follows from that:
//
//   - The customer's submission creates a PENDING row and grants NOTHING. It does
//     not touch users.account_type. Claiming to be a business must not lift a
//     single limit, or the whole tier system is opt-out.
//   - Approval is a separate admin action, recorded with the reviewer's id.
//   - `status` is the only mutable column, so an approval decision is traceable
//     to a row that still shows what was submitted.
//
// 9PSB WaaS v3.1 exposes corporate endpoints (/corporates/submit,
// /corporates/status?tin=, /corporates/update) which are NOT yet wired up:
// provider corporate onboarding needs credentials and a sandbox corporate record.
// `providerRef` and `providerStatus` exist to hold that state once available, so
// adopting it later is not a schema change.
export const businessVerifications = pgTable("business_verifications", {
  id: serial("id").primaryKey(),
  userId: varchar("user_id").notNull(),
  /** Registered business name, as it appears on the CAC certificate. */
  businessName: text("business_name").notNull(),
  /** CAC registration number (RC/BN). */
  registrationNumber: text("registration_number").notNull(),
  /** Tax Identification Number — 9PSB keys corporate status lookups on this. */
  tin: text("tin"),
  businessType: text("business_type"),          // LTD | BN | NGO | PLC | OTHER
  incorporationDate: text("incorporation_date"),
  businessAddress: text("business_address"),
  /*
   * ── The four 9PSB-mandatory fields below are collected from the CUSTOMER ────
   *
   * `corporates/submit` marks email, phoneNo, industrialSector,
   * contactPersonFirstName and contactPersonLastName mandatory. They used to be
   * read from the ADMIN's request body at submission time with `?? ""`
   * fallbacks, which meant an admin who did not happen to type them sent empty
   * strings for mandatory fields — and 9PSB answer that with a generic
   * "Validation failed" naming no field.
   *
   * They belong here because the customer is the only person who actually knows
   * their own trading email, their switchboard number, their sector and who the
   * contact person is. An admin filling them in is an admin guessing.
   *
   * Nullable at the database level because this table predates them; required at
   * the submit route, which is where a customer can still be told what is
   * missing.
   */
  businessEmail: text("business_email"),
  businessPhone: text("business_phone"),
  /** 9PSB's `industrialSector`. Free text — they publish no enumeration. */
  industrialSector: text("industrial_sector"),
  contactPersonFirstName: text("contact_person_first_name"),
  contactPersonLastName: text("contact_person_last_name"),
  /**
   * JSON array of directors. **BVNs are encrypted, never raw.**
   *
   * This comment used to say "Never raw BVNs" and nothing enforced it — the
   * submit route `JSON.stringify`d whatever the client sent, so a plaintext BVN
   * landed here and the admin queue handed it to a browser. Serialisation now
   * goes through `business/directors.ts`, which encrypts each BVN with the same
   * AES-256-GCM helper that protects `users.bvn_encrypted` and keeps only the
   * last four digits in clear for identification.
   *
   * Shape per entry: firstName, lastName, otherNames?, address, gender,
   * dateOfBirth, email, phoneNo, bvnEncrypted, bvnLast4, role?, plus optional
   * identification fields.
   */
  directors: text("directors"),
  /** JSON array of uploaded document references. */
  documents: text("documents"),
  /** PENDING | UNDER_REVIEW | APPROVED | REJECTED */
  status: text("status").default("PENDING").notNull(),
  /** Why a rejection happened, so the customer can fix and resubmit. */
  reviewNote: text("review_note"),
  reviewedBy: text("reviewed_by"),
  reviewedAt: timestamp("reviewed_at"),
  /** 9PSB corporate reference, once corporate onboarding is live. */
  providerRef: text("provider_ref"),
  providerStatus: text("provider_status"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => ({
  userIdx: index("business_verifications_user_idx").on(t.userId),
  statusIdx: index("business_verifications_status_idx").on(t.status),
}));
export type BusinessVerification = typeof businessVerifications.$inferSelect;

// ── Personal-detail change requests ──────────────────────────────────────────
//
// A customer asking to have their name or date of birth corrected, for an
// administrator to approve or refuse.
//
// This inverts what existed. The only route to a name change was
// `users.allow_name_edit`: an admin flipped the flag, the customer then got one
// self-revoking edit, and the flag turned itself off on save. Same two parties,
// same decision, wrong order — the customer, who is the only person who knows
// what is wrong, had no way to say so, and the admin granting the flag was
// authorising "a name change" in the abstract because nothing recorded what had
// been asked for. The Personal details screen showed no affordance at all until
// the flag was set, so to a customer needing a correction the product had no
// answer.
//
// Following `business_verifications` above: uppercase `status`, a `reviewNote`
// for the refusal reason, and the reviewer's id and timestamp on the row.
//
// NOT append-only, and deliberately not in APPEND_ONLY_TABLES — `status` is a
// workflow column that has to move. The tamper-evident copy of the decision is
// `admin_audit_logs`, which is where the approval is recorded with its actor.
export const profileChangeRequests = pgTable("profile_change_requests", {
  id: serial("id").primaryKey(),
  userId: varchar("user_id").notNull(),
  /**
   * JSON array of `FieldChange` — field, label, from, to.
   *
   * The BEFORE value is stored alongside the after, not derived at review time.
   * A request submitted on Monday and approved on Thursday must show the reviewer
   * what the account held when the customer asked; deriving `from` live would
   * silently rewrite the request if anything else changed in between, and the
   * approval would then apply to a diff nobody agreed to.
   */
  changes: text("changes").notNull(),
  /** Why the customer needs it. Mandatory — see REASON_MIN_LENGTH. */
  reason: text("reason").notNull(),
  /**
   * PENDING | PROCESSING | APPROVED | REJECTED | WITHDRAWN
   *
   * `PROCESSING` is the gate. An approval used to write the new name in the same request
   * that recorded the decision, which meant the local database was the first and only
   * authority: if anything downstream could not be brought into line, PulsePay already
   * held a name nothing else agreed with. The reviewer's decision now moves the request to
   * PROCESSING, the preconditions are re-checked against live state, and only then is the
   * name armed. A failure leaves the customer's existing name untouched and lands on
   * REJECTED.
   */
  status: text("status").default("PENDING").notNull(),
  /**
   * Storage KEY for the supporting document — never a public URL.
   *
   * A name correction on a bank account is a decision about identity, and the reviewer
   * needs the evidence: a NIN slip, voter's card, passport or court affidavit. The column
   * holds the object key that `documentStorage`'s StorageService returns, and the document
   * is served to administrators through the same 60-second HMAC-signed token used for KYC
   * documents.
   *
   * Deliberately NOT a public `document_url`. A durable, guessable URL to a customer's
   * identity document is a standing disclosure that outlives the review, survives in
   * browser history and cannot be revoked; the signed-token route is already built and
   * already audited. The admin API still exposes a `documentUrl` field — it is just a
   * short-lived tokenised one, minted per view.
   */
  documentKey: text("document_key"),
  /** NIN_SLIP | VOTERS_CARD | PASSPORT | DRIVERS_LICENCE | COURT_AFFIDAVIT | OTHER */
  documentType: text("document_type"),
  /**
   * Storage KEY for the customer's signed letter of authorisation — never a public URL.
   *
   * ## The authority for the change, in the customer's own words
   *
   * Held separately from `document_key` because the two documents answer different questions and a
   * reviewer needs both. `document_key` is EVIDENCE — a NIN slip or affidavit showing the correct
   * spelling. This is the INSTRUCTION: a short letter the customer writes, signs and dates, asking
   * PulsePay to correct the name on their account.
   *
   * ## Replaces consent_email / consent_given_at / consent_statement
   *
   * Those three columns held a tick-box and an e-mail address. They are dropped from the model (not
   * from the database — an audit trail should outlive the mechanism that produced it) for two
   * reasons:
   *
   *  - **A tick-box is not an instruction.** It records that a screen was passed. A signed, dated
   *    letter in the customer's handwriting is the thing that can be produced years later and still
   *    mean what it meant.
   *  - **The wording was wrong about who PulsePay is.** The statement the customer agreed to had
   *    PulsePay forwarding their documents elsewhere and described a third party contacting them.
   *    PulsePay is the customer's account provider; it reviews this request and applies the change
   *    itself. The copy now says that, and the letter is addressed to PulsePay.
   *
   * Served to administrators through the same 60-second HMAC-signed token as `document_key`, and
   * for the same reason: a durable URL to a signed customer letter is a standing disclosure that
   * outlives the review and cannot be revoked.
   */
  authorisationLetterKey: text("authorisation_letter_key"),
  /**
   * Why verification failed, for operators only.
   *
   * Kept apart from `review_note` because that field is shown to the customer. A
   * precondition failure is internal detail — which check tripped, on which field — and the
   * customer gets a fixed first-party sentence instead. Two columns is what makes "never
   * show the customer a technical reason" enforceable rather than a habit.
   */
  internalFailureReason: text("internal_failure_reason"),
  /** Mandatory on a rejection, so the customer can act on the refusal. */
  reviewNote: text("review_note"),
  reviewedBy: varchar("reviewed_by"),
  reviewedAt: timestamp("reviewed_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => ({
  userIdx: index("profile_change_requests_user_idx").on(t.userId),
  statusIdx: index("profile_change_requests_status_idx").on(t.status),
  /**
   * At most one request IN FLIGHT per customer.
   *
   * Partial unique index rather than a check in the handler: two taps on a slow
   * connection are two concurrent inserts, and a handler-level "does a PENDING one
   * already exist" check cannot see a row another transaction has not committed
   * yet. Without this the reviewer gets two identical requests and approving both
   * applies the same change twice — harmless for a name, but it makes the queue
   * untrustworthy, and the handler's own 409 would look like it worked.
   *
   * `PROCESSING` is included, and that is the whole reason this comment changed. The
   * predicate used to be `status = 'PENDING'` alone, which was complete while PENDING
   * was the only in-flight state. Once an approval moves a request to PROCESSING while
   * verification runs, a PENDING-only predicate stops blocking: the customer could
   * submit a second request against a name that is mid-change, and the two would race
   * to arm different values. "In flight" means not yet decided, and both states qualify.
   */
  onePending: uniqueIndex("profile_change_requests_one_pending_idx")
    .on(t.userId)
    .where(sql`status IN ('PENDING', 'PROCESSING')`),
}));
export type ProfileChangeRequest = typeof profileChangeRequests.$inferSelect;

// ── Card lifecycle events (append-only) ──────────────────────────────────────
//
// One row per attempted card state change, whoever initiated it — customer,
// admin, fraud engine, maintenance cron, or the issuer via webhook.
//
// This exists because "we froze the card" was previously unprovable. A card could
// be frozen locally with no provider call (the PIN-lockout path did exactly that),
// or frozen at the provider while the local write failed, and afterwards there was
// no record of who asked, what was sent, or what came back. For a control that
// customers are told protects their money, and that a regulator may ask about,
// that is not good enough.
//
// Append-only, enforced by a database trigger: the whole point is that the trail
// survives someone later deciding it looks bad.
export const cardLifecycleEvents = pgTable("card_lifecycle_events", {
  id: serial("id").primaryKey(),
  /** the issuer card id. Not a FK: the row must outlive the card record. */
  cardId: text("card_id").notNull(),
  /** Card owner, for investigation joins. */
  userId: varchar("user_id").notNull(),
  /** FREEZE | UNFREEZE | TERMINATE | RECONCILE */
  action: text("action").notNull(),
  /** CUSTOMER | ADMIN | FRAUD_ENGINE | SYSTEM | ISSUER_WEBHOOK */
  actorType: text("actor_type").notNull(),
  /** userId / adminId / "SYSTEM". Never null — someone or something did this. */
  actorId: text("actor_id").notNull(),
  /** Why. Mandatory for admin actions so there are no silent changes. */
  reason: text("reason"),
  /** Free-text investigation note. */
  note: text("note"),
  previousStatus: text("previous_status").notNull(),
  newStatus: text("new_status").notNull(),
  /** The exact the issuer operation attempted, e.g. "POST /cards/{id}/block". */
  providerOperation: text("provider_operation"),
  /** SUCCESS | FAILED | SKIPPED | UNKNOWN — SKIPPED covers mock/local-only cards. */
  providerOutcome: text("provider_outcome"),
  /** Verbatim provider response or error, truncated. The evidence. */
  providerResponse: text("provider_response"),
  /** Sync status after this event. */
  syncStatus: text("sync_status").notNull(),
  /** Links a protective freeze back to the alert that caused it. */
  fraudAlertId: integer("fraud_alert_id"),
  ipAddress: text("ip_address"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({
  cardIdx: index("card_lifecycle_events_card_idx").on(t.cardId),
  userIdx: index("card_lifecycle_events_user_idx").on(t.userId),
  createdIdx: index("card_lifecycle_events_created_idx").on(t.createdAt),
}));
export type CardLifecycleEvent = typeof cardLifecycleEvents.$inferSelect;

// ── Compliance Document Vault (metadata only — files referenced by URL) ──────
export const complianceDocuments = pgTable("compliance_documents", {
  id: serial("id").primaryKey(),
  title: text("title").notNull(),
  category: text("category").notNull(),           // AML_CFT | PRIVACY | KYC_PROCEDURES | STR | OTHER
  version: text("version").notNull().default("1.0"),
  fileUrl: text("file_url"),                      // external URL or internal reference
  uploadedBy: text("uploaded_by"),
  uploadedAt: timestamp("uploaded_at").defaultNow().notNull(),
  isActive: boolean("is_active").default(true).notNull(),
  notes: text("notes"),
});
export type ComplianceDocument = typeof complianceDocuments.$inferSelect;



// ── Dual control (four eyes) ─────────────────────────────────────────────────
//
// A draft of an administrative action that will not take effect until a SECOND
// administrator approves it. See artifacts/api-server/src/fourEyes.ts for the
// enforcement and for why each column exists.
//
// Deliberately NOT in APPEND_ONLY_TABLES. This is a workflow record, not a log:
// its state column has to change — PENDING to APPROVED to EXECUTED — and an
// append-only trigger would make the feature impossible rather than tamper-proof.
// The tamper-evident copy lives in admin_audit_logs, which IS append-only and
// which records every approve and reject call as it happens.
export const adminPendingActions = pgTable("admin_pending_actions", {
  id: serial("id").primaryKey(),
  // Stable identifier for the KIND of action, e.g. USER_BALANCE_ADJUST. Named
  // separately from the path so a route rename does not orphan history.
  actionKey: text("action_key").notNull(),
  method: text("method").notNull(),
  path: text("path").notNull(),
  targetType: text("target_type"),
  targetId: text("target_id"),
  // The exact request body, and a fingerprint of it. The fingerprint is what makes
  // an approval specific: without it, approving "credit ₦100" would license
  // executing "credit ₦10,000,000" with the same token.
  payload: text("payload").notNull(),
  fingerprint: text("fingerprint").notNull(),
  // Why. A dual-control record with no stated reason cannot be reviewed later, only
  // counted.
  reason: text("reason"),
  requestedBy: text("requested_by").notNull(),
  requestedByEmail: text("requested_by_email"),
  requestedAt: timestamp("requested_at").defaultNow().notNull(),
  // PENDING | APPROVED | REJECTED | EXECUTED | EXPIRED
  state: text("state").notNull().default("PENDING"),
  approvedBy: text("approved_by"),
  approvedByEmail: text("approved_by_email"),
  approvedAt: timestamp("approved_at"),
  rejectedBy: text("rejected_by"),
  rejectionReason: text("rejection_reason"),
  decidedAt: timestamp("decided_at"),
  executedAt: timestamp("executed_at"),
  // A draft is not an open-ended licence; an approval granted last month must not
  // still be spendable today.
  expiresAt: timestamp("expires_at").notNull(),
  requestIp: text("request_ip"),
});

export type AdminPendingAction = typeof adminPendingActions.$inferSelect;
export type InsertAdminPendingAction = typeof adminPendingActions.$inferInsert;

/**
 * Manual balance adjustments, as a reviewed request rather than an immediate act.
 *
 * Creating money by hand is the highest-risk action in the product, and it used to be a single PATCH
 * that moved the money in the same breath as asking for it. This table is the record: who asked, why,
 * on what evidence, who decided, whether any rule was overridden, and which ledger entry resulted.
 *
 * A dedicated table rather than `admin_pending_actions`, which stores a generic payload blob. Two of
 * the requirements cannot be expressed in a blob: supporting evidence has to be a field a reviewer can
 * be required to read, and the resulting ledger entry has to be joinable back to the decision that
 * caused it. An audit trail that cannot answer "show me the entry this approval produced" is a log, not
 * an audit trail.
 */
export const balanceAdjustmentRequests = pgTable("balance_adjustment_requests", {
  id: serial("id").primaryKey(),

  /** The customer whose balance would move. */
  userId: varchar("user_id").notNull().references(() => users.id),
  walletId: integer("wallet_id"),

  /** CREDIT | DEBIT. Stored explicitly rather than inferred from the sign of `amount`. */
  direction: text("direction").notNull(),
  /** Always a positive magnitude; `direction` carries the sign. */
  amount: numeric("amount", { precision: 14, scale: 2 }).notNull(),

  /** Why this adjustment is owed. Not optional: a request with no stated reason cannot be reviewed. */
  reason: text("reason").notNull(),
  /**
   * What backs the claim — a ticket reference, a provider statement line, a complaint id.
   *
   * Required for the same reason as `reason` and it is not the same field: "goodwill for a failed
   * transfer" is a justification, "transfer #4821, provider responseCode 09" is evidence. A reviewer
   * approving on the first alone is rubber-stamping.
   */
  evidence: text("evidence").notNull(),
  /** When the adjustment is a refund, the transaction it refunds — drives the duplicate-refund guard. */
  sourceTransactionId: integer("source_transaction_id"),

  /** PENDING | EXECUTED | REJECTED | EXPIRED. `EXECUTED` means approved AND applied. */
  state: text("state").notNull().default("PENDING"),

  requestedBy: varchar("requested_by").notNull(),
  requestedByEmail: text("requested_by_email"),
  requestedAt: timestamp("requested_at").defaultNow().notNull(),
  requestIp: text("request_ip"),

  decidedBy: varchar("decided_by"),
  decidedByEmail: text("decided_by_email"),
  decidedAt: timestamp("decided_at"),
  rejectionReason: text("rejection_reason"),

  /**
   * Whether a Super Admin bypassed a rule that would otherwise have refused this.
   *
   * A boolean plus the named rules, because "approved by the Super Admin" and "approved by the Super
   * Admin who also raised it" are different facts and only one of them needs explaining later. An
   * override that is not visibly an override is worse than no control, since it reads as routine.
   */
  overrideUsed: boolean("override_used").default(false).notNull(),
  /** Comma-separated `OverrideKind` values: SELF_APPROVAL, EXPIRED_REQUEST. */
  overrideKinds: text("override_kinds"),

  /** The wallet ledger row this adjustment produced. The other end of the audit trail. */
  executedTransactionId: integer("executed_transaction_id"),
  executedAt: timestamp("executed_at"),
  /**
   * True when the approval was a rehearsal by or against a test account and moved no money.
   *
   * Recorded rather than rejected so a developer can walk the entire workflow and see a terminal state,
   * while the row itself still says plainly that no money moved.
   */
  simulated: boolean("simulated").default(false).notNull(),

  /** An approval granted last month must not still be spendable today. */
  expiresAt: timestamp("expires_at").notNull(),
}, (t) => ({
  /** The review queue: pending first, oldest first. */
  byState: index("balance_adjustment_requests_state_idx").on(t.state, t.requestedAt),
  /** Every adjustment ever raised against one customer. */
  byUser: index("balance_adjustment_requests_user_idx").on(t.userId, t.requestedAt.desc()),
  /**
   * One adjustment per produced ledger row. Partial because it is null until execution, and this is
   * what makes "the money moved twice for one approval" impossible to represent.
   */
  uniqueExecutedTransaction: uniqueIndex("balance_adjustment_requests_executed_txn_key")
    .on(t.executedTransactionId)
    .where(sql`executed_transaction_id IS NOT NULL`),
}));

export type BalanceAdjustmentRequest = typeof balanceAdjustmentRequests.$inferSelect;
export type InsertBalanceAdjustmentRequest = typeof balanceAdjustmentRequests.$inferInsert;


// ── Admin WebAuthn / FIDO2 ───────────────────────────────────────────────────
//
// Separate from the webauthn_* columns on `users`, which hold exactly one
// customer credential and are overwritten on re-registration. An administrator
// needs several — a security key and a laptop, so that losing one is an
// inconvenience rather than a lockout — and that cannot be expressed in columns
// on the user row. See artifacts/api-server/src/adminWebauthn.ts.
export const adminWebauthnCredentials = pgTable("admin_webauthn_credentials", {
  id: serial("id").primaryKey(),
  userId: text("user_id").notNull(),
  // Base64url, as the browser reports it. Unique across the table: the same
  // authenticator must not appear twice, or the older row's stale counter makes
  // every later assertion look like a clone.
  credentialId: text("credential_id").notNull().unique(),
  publicKey: text("public_key").notNull(),
  counter: integer("counter").notNull().default(0),
  deviceLabel: text("device_label"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  lastUsedAt: timestamp("last_used_at"),
  // Soft delete: which key was removed, and when, is part of the security history
  // of an administrator's account.
  revokedAt: timestamp("revoked_at"),
});

export type AdminWebauthnCredential = typeof adminWebauthnCredentials.$inferSelect;

// The WebAuthn challenge, stored rather than kept in the session.
//
// At LOGIN there is no admin session to hold it, the API runs more than one
// replica, and a challenge is the whole replay defence — so it has to survive a
// different process, survive a restart, and be usable exactly once.
export const adminWebauthnChallenges = pgTable("admin_webauthn_challenges", {
  id: serial("id").primaryKey(),
  userId: text("user_id").notNull(),
  purpose: text("purpose").notNull(), // register | authenticate
  challenge: text("challenge").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  consumedAt: timestamp("consumed_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export type AdminWebauthnChallenge = typeof adminWebauthnChallenges.$inferSelect;


// ── QR code acceptance (9PSB WaaS §QR) ───────────────────────────────────────
//
// Two tables: the merchant identity 9PSB issue us, and the codes issued under
// it. Both exist because 9PSB's identifiers are the ONLY handle on a QR code and
// they are not derivable from anything we already store.
//
// WHY THIS IS PERSISTED AT ALL, RATHER THAN CALLED THROUGH
// ─────────────────────────────────────────────────────────────────────────────
// When somebody scans a code, what comes back from `qr/properties` is a
// `subMerchantNo` — not a user id, not an account number, not a name we control.
// If we do not store the mapping from subMerchantNo to our own user, a scanned
// PulsePay code is unattributable, which is the same dead end as an
// unattributable inbound credit. `qr_codes.sub_merchant_no` being unique is what
// makes "who does this code belong to?" answerable.
//
// WHAT THESE TABLES MUST NOT BECOME
// ─────────────────────────────────────────────────────────────────────────────
// Not a ledger. No balances, no amounts received, no settlement state. Money
// that arrives against a code is credited through the normal inbound-credit path
// into `transactions`, where the cap, the fee and the attribution rules already
// live. Recording received amounts here as well would create a second,
// divergent, unaudited account of the same money.

export const qrMerchants = pgTable("qr_merchants", {
  id: serial("id").primaryKey(),
  userId: varchar("user_id").notNull(),
  // 9PSB's identifier, e.g. "M0000033800". Unique across the platform because
  // it is theirs, globally scoped, and issued once.
  merchantNo: text("merchant_no").notNull(),
  // Snapshot of what was registered. Kept even if the user later edits their
  // business details, because this is what 9PSB hold — a mismatch between the
  // two is a fact worth being able to see rather than something to overwrite.
  name: text("name").notNull(),
  email: text("email"),
  address: text("address"),
  tin: text("tin").notNull(),
  // The 9PSB wallet NUBAN that settlements land in. Stored so the settlement
  // destination can be verified against `virtual_accounts` without another
  // provider round trip.
  accountNo: text("account_no").notNull(),
  accountName: text("account_name"),
  // Who absorbs the NIBSS QR fee, AS 9PSB RECORDED IT — not as we requested it.
  merchantBearsFee: boolean("merchant_bears_fee").default(true).notNull(),
  status: text("status").default("ACTIVE").notNull(), // ACTIVE | DISABLED
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => ({
  merchantNoIdx: uniqueIndex("qr_merchants_merchant_no_idx").on(t.merchantNo),
  // One merchant registration per user. A second would split their codes across
  // two 9PSB identities with no way to tell which is authoritative.
  userIdx: uniqueIndex("qr_merchants_user_idx").on(t.userId),
  tinIdx: index("qr_merchants_tin_idx").on(t.tin),
}));

export type QrMerchant = typeof qrMerchants.$inferSelect;

export const qrCodes = pgTable("qr_codes", {
  id: serial("id").primaryKey(),
  userId: varchar("user_id").notNull(),
  merchantNo: text("merchant_no").notNull(),
  // Unique per code and the key scanning resolves against. This is the column
  // that makes an inbound QR payment attributable.
  subMerchantNo: text("sub_merchant_no").notNull(),
  // OUR reference, minted by us. Source of truth for correlation.
  //
  // 9PSB's own documented dynamic-QR example echoes back a DIFFERENT reference
  // than the request sent, so `provider_reference` is recorded separately rather
  // than trusted as the same value.
  reference: text("reference").notNull(),
  providerReference: text("provider_reference"),
  type: text("type").notNull(), // FIXED | DYNAMIC
  // The EMVCo/NIBSS TLV payload. NOT an image, and not a URL despite the name
  // 9PSB gave it. Stored because re-fetching is impossible: there is no
  // "get my codes" endpoint, so if we lose this the code cannot be redisplayed.
  codeUrl: text("code_url").notNull(),
  // Money as a fixed-2 string, matching every other amount column here.
  // NULL means "payer chooses" — distinct from '0.00', which would render as
  // ₦0.00 on a payment screen and is never a real ask.
  fixedAmount: text("fixed_amount"),
  // Dynamic-code order identifiers. Absent (null) for fixed codes.
  orderNo: text("order_no"),
  orderSn: text("order_sn"),
  // What the merchant calls this code — a branch, a till, a customer's name.
  label: text("label"),
  status: text("status").default("ACTIVE").notNull(), // ACTIVE | DISABLED
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => ({
  subMerchantNoIdx: uniqueIndex("qr_codes_sub_merchant_no_idx").on(t.subMerchantNo),
  userIdx: index("qr_codes_user_idx").on(t.userId),
  merchantNoIdx: index("qr_codes_merchant_no_idx").on(t.merchantNo),
  // Our reference is unique per user, not globally: a batch reference is reused
  // across the codes in that batch, and two users could legitimately mint the
  // same client-side reference string.
  userReferenceIdx: index("qr_codes_user_reference_idx").on(t.userId, t.reference),
  orderSnIdx: index("qr_codes_order_sn_idx").on(t.orderSn),
}));

export type QrCode = typeof qrCodes.$inferSelect;

export const QR_TYPE_FIXED = "FIXED" as const;
export const QR_TYPE_DYNAMIC = "DYNAMIC" as const;
export const QR_STATUS_ACTIVE = "ACTIVE" as const;
export const QR_STATUS_DISABLED = "DISABLED" as const;


// ── Biller brands (telcos, DISCOs, cable TV) ─────────────────────────────────
//
// The catalogue of things a customer can pay, and how to draw each one.
//
// WHY THIS TABLE EXISTS
// ─────────────────────────────────────────────────────────────────────────────
// The brand list used to live only as a hardcoded array in the mobile bundle
// (`lib/providerBrands.ts`) and, separately, as four more copies in the web app.
// Two consequences: correcting a wrong logo or adding a biller needed an app
// release and a store review, and the two clients drifted — web listed nine
// DISCOs with different id strings than mobile's eight.
//
// WHY BOTH `logo_url` AND `mark`/`bg_color`/`fg_color`
// ─────────────────────────────────────────────────────────────────────────────
// This is the important part. `logo_url` is the real brand logo. The mark and
// colours are the drawn tile that was there before, and they are KEPT rather
// than replaced.
//
// The header of `providerBrands.ts` argued against remote logos precisely
// because a payment screen showing blank squares while images load is worse than
// one showing solid tiles. That objection is right, and it is answered by
// keeping both: the tile renders instantly from these columns, and the logo
// replaces it once decoded. If the logo never arrives — offline, 404, a domain
// with no brand record — the tile is simply what stays. There is never an empty
// square, which is the invariant the original design was protecting.
//
// WHAT `domain` IS FOR
// ─────────────────────────────────────────────────────────────────────────────
// Brandfetch resolves logos by domain, so the domain is the input and
// `logo_url` is the composed CDN address. Both are stored: the URL so clients
// need no knowledge of the provider or its client id, and the domain so a
// wrong logo can be corrected by fixing the domain rather than by hand-crafting
// a URL.
//
// `logo_checked_at` and `logo_ok` exist so a domain that has no logo is not
// retried on every render forever, and so an operator can see which brands
// resolved without opening the app.

export const billerBrands = pgTable("biller_brands", {
  id: serial("id").primaryKey(),
  /**
   * The identifier the payment APIs already expect — "MTN", "IKEJA", "DSTV".
   *
   * Never changed for cosmetic reasons: it is sent to the provider on a real
   * purchase, so renaming it breaks vending. The customer-facing string is
   * `label`.
   */
  billerId: varchar("biller_id").notNull(),
  /** network | cable | disco */
  kind: varchar("kind").notNull(),
  /** What the customer reads. Safe to change — e.g. 9mobile trading as T2. */
  label: text("label").notNull(),
  /** Long name, shown as a subtitle. DISCOs use it for coverage areas. */
  hint: text("hint"),

  /** The brand's own domain, e.g. "mtn.ng". The input to logo resolution. */
  domain: text("domain"),
  /**
   * An operator-hosted logo that ALWAYS wins over the composed Brandfetch URL.
   *
   * Brandfetch has no usable record for a handful of Nigerian billers — Glo, T2
   * (9mobile), and several DISCOs (IKEDC and the like). For those we host our own
   * high-res asset and put its https URL here. The read path returns this in
   * preference to `logo_url`, and the refresh job never composes or overwrites a
   * row that has it — so a hosted mark is authoritative and permanent, not a
   * "vouched-for guess" that a re-resolve could clobber. Null means "no custom
   * asset, use the composed Brandfetch URL below".
   *
   * `_dark` is the dark-theme variant; when null the light custom logo is used on
   * both themes (a single flat mark usually reads on either), falling back to the
   * composed dark URL only if there is no custom logo at all.
   */
  customLogoUrl: text("custom_logo_url"),
  customLogoUrlDark: text("custom_logo_url_dark"),
  /** Fully-composed logo URL. Built server-side so no client holds provider config. */
  logoUrl: text("logo_url"),
  /**
   * The dark-theme treatment of the same mark.
   *
   * Two columns rather than one because the theme is baked into the URL — the CDN
   * has no "auto". A client that supports light and dark needs both addresses and
   * picks per render; resolving a single one server-side would mean every customer
   * on the other theme gets a mark that disappears into their background.
   */
  logoUrlDark: text("logo_url_dark"),
  /** When the URLs were last composed. */
  logoCheckedAt: timestamp("logo_checked_at"),
  /**
   * Whether a human vouched for this URL.
   *
   * NOT "we checked it". There is deliberately no server-side probe — Brandfetch
   * blocks datacenter requests as automated traffic, so a probe would have
   * recorded `false` for every brand while the logos worked on every real device.
   * See `billers/brandLogo.ts`. Set true when an operator pastes a URL in;
   * otherwise null.
   */
  logoOk: boolean("logo_ok"),

  /** ≤4 characters drawn in the tile, in the brand's own casing. */
  mark: text("mark"),
  bgColor: text("bg_color"),
  fgColor: text("fg_color"),

  isActive: boolean("is_active").default(true).notNull(),
  sortOrder: integer("sort_order").default(0).notNull(),
  updatedBy: varchar("updated_by"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => ({
  // One record per biller. Two would make "which logo for MTN?" undecidable.
  billerIdIdx: uniqueIndex("biller_brands_biller_id_idx").on(t.billerId),
  kindIdx: index("biller_brands_kind_idx").on(t.kind),
}));

export type BillerBrand = typeof billerBrands.$inferSelect;

export const BILLER_KIND_NETWORK = "network" as const;
export const BILLER_KIND_CABLE = "cable" as const;
export const BILLER_KIND_DISCO = "disco" as const;


// ── Card Merchant Brands ──────────────────────────────────────────────────────
//
// The brand catalogue for merchants a customer's card was actually used at.
//
// WHY THIS IS A SEPARATE TABLE FROM `biller_brands`
// ─────────────────────────────────────────────────────────────────────────────
// They look similar and they are not the same problem. `biller_brands` is a
// CLOSED set — fifteen Nigerian billers, hand-seeded, each with a domain an
// operator typed. Its natural key is a `biller_id` we send to a payment API.
//
// This set is OPEN and unbounded. Nobody can enumerate the merchants a customer
// might tap a card at, so rows are DISCOVERED from transactions rather than
// seeded, the key is derived from a descriptor rather than chosen, and every
// domain is a lookup result rather than an operator's knowledge. That difference
// drives three columns `biller_brands` has no use for: `resolutionSource`,
// `resolutionScore` and `reviewNeeded`.
//
// Sharing one table would mean either polluting the biller catalogue with
// thousands of auto-discovered rows, or teaching every biller read path to filter
// them out. Separate tables keep "the billers we sell" and "the merchants a card
// was used at" as the different things they are.
export const cardMerchants = pgTable("card_merchants", {
  id: serial("id").primaryKey(),
  /**
   * The normalised descriptor — lowercase alphanumerics only, e.g. "netflix".
   *
   * Derived, not chosen, by `cards/merchantDescriptor.ts`. Two descriptors that
   * normalise the same ARE the same merchant for display purposes, which is what
   * collapses "POS-NETFLIX-US" and "NETFLIX.COM" onto one brand row.
   */
  merchantKey: text("merchant_key").notNull(),
  /**
   * What the customer reads, e.g. "Netflix".
   *
   * Seeded from the parser and freely editable by an operator, because the parser
   * is heuristic and a human correcting one row must not be undone by the next
   * refresh. Never fed back into resolution.
   */
  label: text("label").notNull(),
  /** The raw descriptor this row was first discovered from, for audit. */
  sampleDescriptor: text("sample_descriptor"),
  /** Merchant Category Code, when the provider sent one. */
  mcc: text("mcc"),

  /** The brand's domain. Null means unresolved — show the drawn tile. */
  domain: text("domain"),
  logoUrl: text("logo_url"),
  logoUrlDark: text("logo_url_dark"),
  logoCheckedAt: timestamp("logo_checked_at"),
  /**
   * Whether a human vouched for this URL. NOT "we probed it".
   *
   * Same meaning as on `biller_brands`, and for the same reason: Brandfetch
   * blocks datacenter traffic, so there is no server-side probe. See
   * `billers/brandLogo.ts`.
   */
  logoOk: boolean("logo_ok"),

  /**
   * How the domain was arrived at. The audit trail for a wrong logo.
   *
   *   descriptor — the merchant put its own domain in the descriptor. Certain.
   *   exact      — brand-search returned a name equal to the parsed label.
   *   prefix     — brand-search matched only on a leading prefix. Weaker.
   *   operator   — a human set it.
   *   unresolved — searched and nothing met the bar. Not an error.
   *
   * Stored because "why is there a US Bank logo on my Amazon charge?" must be
   * answerable from the row rather than by re-running a heuristic.
   */
  resolutionSource: text("resolution_source"),
  /** The brand-search relevance score behind `resolutionSource`, for tuning. */
  resolutionScore: numeric("resolution_score", { precision: 10, scale: 2 }),
  /** When resolution last ran, so misses are retried on a schedule not per render. */
  resolvedAt: timestamp("resolved_at"),
  /**
   * Flagged for a human to confirm.
   *
   * Set for the weaker `prefix` matches. A prefix match is right often enough to
   * be worth showing and wrong often enough to be worth checking, and this is
   * what stops that judgement from being invisible.
   */
  reviewNeeded: boolean("review_needed").default(false).notNull(),

  /** ≤4 characters drawn in the tile when there is no logo. */
  mark: text("mark"),
  bgColor: text("bg_color"),
  fgColor: text("fg_color"),

  /** How many transactions have referenced this merchant. Orders the review queue. */
  seenCount: integer("seen_count").default(1).notNull(),
  lastSeenAt: timestamp("last_seen_at").defaultNow(),

  isActive: boolean("is_active").default(true).notNull(),
  updatedBy: varchar("updated_by"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => ({
  // One row per merchant key, so "which logo for Netflix?" has one answer.
  merchantKeyIdx: uniqueIndex("card_merchants_merchant_key_idx").on(t.merchantKey),
  // The resolver's work queue: unresolved and stale rows, busiest first.
  resolvedIdx: index("card_merchants_resolved_idx").on(t.resolvedAt),
  reviewIdx: index("card_merchants_review_idx").on(t.reviewNeeded, t.seenCount),
}));

export type CardMerchant = typeof cardMerchants.$inferSelect;

/** How `card_merchants.resolutionSource` was arrived at. */
export const MERCHANT_SOURCE_DESCRIPTOR = "descriptor" as const;
export const MERCHANT_SOURCE_EXACT = "exact" as const;
export const MERCHANT_SOURCE_PREFIX = "prefix" as const;
export const MERCHANT_SOURCE_OPERATOR = "operator" as const;
export const MERCHANT_SOURCE_UNRESOLVED = "unresolved" as const;


/**
 * Debit cards a customer has chosen to keep for one-tap wallet funding.
 *
 * ## What is stored, and what deliberately is not
 *
 * NOT the card. Not the PAN, not the CVV, not the expiry as the customer typed it.
 * What Flutterwave returns after a successful charge is an `authorization.token` — a
 * merchant-scoped handle that can be charged again without the card being present. That
 * handle is the only thing kept, and it is kept ENCRYPTED (`encryptPii`, AES-256-GCM,
 * `KYC_ENCRYPTION_KEY`), for the same reason the PAN is: a reusable charge token is a
 * bearer credential. Anyone holding it can take the customer's money. A database dump
 * without the environment key must not be enough to do that.
 *
 * `last4`, `brand`, `issuer` and the expiry are held in clear because they are what the
 * customer needs in order to recognise which card they are choosing, and none of them can
 * charge anything on their own.
 *
 * ## Why `tokenFingerprint` exists rather than a unique index on the token
 *
 * Two reasons. A unique index over an encrypted column cannot work — AES-GCM is
 * randomised, so the same token encrypts to a different string every time and every row
 * would look distinct. And putting the token itself in an index would spread the
 * credential into a second on-disk structure with different access controls.
 *
 * The fingerprint is a SHA-256 of the token. It dedupes exactly (same card, same
 * merchant, same handle → same digest) without being reversible into a chargeable value.
 * The unique index is `(userId, tokenFingerprint)`, so funding twice with the same card
 * updates one row instead of accumulating duplicates in the customer's picker — and it is
 * scoped per user so two people using the same corporate card each keep their own.
 */
export const fundingCards = pgTable("funding_cards", {
  id: serial("id").primaryKey(),
  userId: varchar("user_id").notNull().references(() => users.id),
  /** Which gateway issued the token. Today always "flutterwave". */
  provider: text("provider").default("flutterwave").notNull(),
  /**
   * The gateway's reusable authorization, AES-256-GCM encrypted.
   *
   * Never returned by any route, never logged, never placed in an index. Decrypted
   * only at the moment a tokenized charge is sent.
   */
  tokenEncrypted: text("token_encrypted").notNull(),
  /** SHA-256 of the plaintext token. Dedupe key only — not chargeable. */
  tokenFingerprint: text("token_fingerprint").notNull(),
  /** Last four digits, for recognition. Safe to display. */
  last4: text("last4"),
  /** visa | mastercard | verve — as the provider reported it. */
  brand: text("brand"),
  /** The issuing bank, when the provider names it. */
  issuer: text("issuer"),
  expMonth: text("exp_month"),
  expYear: text("exp_year"),
  /**
   * Whether this token may still be charged.
   *
   * Set false rather than deleting the row when a tokenized charge is refused for a
   * reason that will not improve — an expired card, a revoked mandate. Kept so the
   * customer sees "this card no longer works" instead of a card silently vanishing
   * from the picker, and so a stale token is never retried.
   */
  isActive: boolean("is_active").default(true).notNull(),
  /** Why it was deactivated, for support. */
  deactivatedReason: text("deactivated_reason"),
  /** Ordering for the picker: the card they last used comes first. */
  lastUsedAt: timestamp("last_used_at"),
  /** The funding reference that produced this token, for tracing back to the charge. */
  sourceReference: text("source_reference"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => [
  // One row per (customer, card). See the docblock for why this is the digest and
  // not the token.
  uniqueIndex("funding_cards_user_fingerprint_idx").on(t.userId, t.tokenFingerprint),
  // The picker's query: this customer's usable cards, most recently used first.
  index("funding_cards_user_active_idx").on(t.userId, t.isActive, t.lastUsedAt),
]);

export type FundingCard = typeof fundingCards.$inferSelect;

/** Reasons a stored token stops being chargeable. Text, per the no-pgEnum convention. */
export const FUNDING_CARD_EXPIRED = "expired" as const;
export const FUNDING_CARD_REVOKED = "revoked" as const;
export const FUNDING_CARD_FORGOTTEN = "forgotten_by_customer" as const;



// ── PulsePay-owned bill catalogue ─────────────────────────────────────────────
//
// ## What this owns, and what it deliberately does not
//
// PulsePay owns the STOREFRONT: which billers and packages exist, what they are called, how they
// are grouped, ordered and featured, whether they are visible, and which provider vends each one.
// The provider remains authoritative for the LIVE PRICE and for the actual vend — this schema
// stores no price column anywhere, on purpose. See `billCatalogue/README.md`.
//
// ## Why this is relational and `bank_controls` is not enough
//
// Bill configuration lives today in `bank_controls` as JSON blobs — `bills_product_map_9psb`,
// `bills_product_map_vtpass` — keyed by a whole product key string. That arrangement produced two
// of the incidents this table set is a response to:
//
//   • A mapping keyed on a vocabulary nothing sends is indistinguishable from a correct one. The
//     VTpass electricity table was keyed on `ikejaelectric` while the route sends `IKEJA`, and
//     nothing could detect it because a JSON object has no referential integrity — a key that
//     matches no product is just a key.
//   • `KAEDCO` resolved to `AEDC` because provider names were matched by substring at runtime.
//     A stored, unique, foreign-keyed mapping cannot silently point two billers at one id.
//
// So the presentation layer and the provider mapping are separate tables with real constraints,
// and a product can be reordered or renamed without touching anything the provider sees.
//
// ## Why `archived_at` exists when the rest of this schema uses `is_active`
//
// `is_active` and archiving answer different questions and the admin surface needs both. A
// disabled product is one an operator intends to bring back — a bouquet withdrawn for a month, a
// disco with an outage — and it must keep its ordering, its mapping and its history. An archived
// product is one that should stop appearing in the admin list at all. Collapsing them would mean
// the only way to tidy the list is to destroy the mapping, and the mapping is what a historic
// transaction's provider code was resolved through.
//
// Nothing is ever hard-deleted: a ledger row from 2024 names a product by its public id, and a row
// that vanishes turns a reconciliation question into an unanswerable one.

export const billCatalogueCategories = pgTable("bill_catalogue_categories", {
  id: serial("id").primaryKey(),
  /**
   * The stable key the rest of the platform already speaks — `cable`, `electricity`.
   *
   * Matches `CatalogueKind` in billerCatalogue.ts and the `kind` query parameter on
   * `GET /api/bills/catalogue`, so a category is addressable without a join. Never renamed for
   * cosmetic reasons: `label` is the customer-facing string.
   */
  key: varchar("key", { length: 40 }).notNull(),
  label: text("label").notNull(),
  description: text("description"),
  /** Feather icon name, so the storefront does not hardcode one per category. */
  icon: text("icon"),
  sortOrder: integer("sort_order").default(0).notNull(),
  isActive: boolean("is_active").default(true).notNull(),
  updatedBy: varchar("updated_by"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => [
  uniqueIndex("bill_catalogue_categories_key_idx").on(t.key),
  index("bill_catalogue_categories_order_idx").on(t.isActive, t.sortOrder),
]);

export type BillCatalogueCategory = typeof billCatalogueCategories.$inferSelect;

export const billCatalogueBillers = pgTable("bill_catalogue_billers", {
  id: serial("id").primaryKey(),
  categoryId: integer("category_id")
    .notNull()
    .references(() => billCatalogueCategories.id),
  /**
   * The identifier that goes on the wire. WIRE-CRITICAL — never changed for presentation.
   *
   * `DSTV`, `GOTV`, `Startimes` are pinned by the zod enum on `POST /api/cable/pay`; the eight
   * disco ids are pinned by `DISCO_ID_TUPLE` in `@workspace/nigeria`, which also builds both apps'
   * tiles. Renaming one is a payment failure and a broken tile, not a copy change — that is what
   * `display_name` is for.
   */
  publicId: varchar("public_id", { length: 60 }).notNull(),
  /** What the customer reads. Safe to change. */
  displayName: text("display_name").notNull(),
  description: text("description"),
  /** Subtitle — DISCOs use it for coverage areas. */
  hint: text("hint"),
  /**
   * The label for the customer's account identifier — "Smartcard / IUC number", "Meter number".
   *
   * Held here rather than in the client so a provider that starts calling it something else is a
   * catalogue edit. Null falls back to the client's own wording.
   */
  customerIdLabel: text("customer_id_label"),
  /**
   * True when the customer types the amount and there are no fixed packages — electricity.
   *
   * Drives whether the storefront renders a package list or an amount box. Stored rather than
   * inferred from `count(products) = 0`, because "this biller has no packages configured yet" and
   * "this biller never has packages" need different empty states.
   */
  amountIsUserEntered: boolean("amount_is_user_entered").default(false).notNull(),
  sortOrder: integer("sort_order").default(0).notNull(),
  isActive: boolean("is_active").default(true).notNull(),
  isFeatured: boolean("is_featured").default(false).notNull(),
  /** Merchandising extras that are not worth a column yet — badge text, a promo note. */
  metadata: jsonb("metadata"),
  archivedAt: timestamp("archived_at"),
  createdBy: varchar("created_by"),
  updatedBy: varchar("updated_by"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => [
  /*
   * One live biller per public id per category.
   *
   * Partial on `archived_at IS NULL` so an archived DSTV row can coexist with its replacement —
   * without that, correcting a mis-created biller would require destroying the row a historic
   * transaction resolved its provider code through.
   */
  uniqueIndex("bill_catalogue_billers_public_id_idx")
    .on(t.categoryId, t.publicId)
    .where(sql`archived_at IS NULL`),
  index("bill_catalogue_billers_storefront_idx").on(t.categoryId, t.isActive, t.sortOrder),
]);

export type BillCatalogueBiller = typeof billCatalogueBillers.$inferSelect;

export const billCatalogueProducts = pgTable("bill_catalogue_products", {
  id: serial("id").primaryKey(),
  billerId: integer("biller_id")
    .notNull()
    .references(() => billCatalogueBillers.id, { onDelete: "cascade" }),
  /**
   * The slug that goes on the wire as `planName`. WIRE-CRITICAL.
   *
   * Must stay `slugifyPlanName(label)`-shaped: historic ledger rows carry it, `resolveCataloguePrice`
   * matches on it (including a legacy contained-segment pass for short names like `compact`), and
   * both clients build React keys and testIDs from it. A cosmetic rename belongs in `display_name`.
   */
  publicId: varchar("public_id", { length: 120 }).notNull(),
  displayName: text("display_name").notNull(),
  description: text("description"),
  /**
   * PulsePay's own RETAIL price for this package, in naira. The customer-facing source of truth.
   *
   * ## Why PulsePay authors this and the provider does not
   *
   * The customer is charged THIS figure regardless of which provider fulfils the vend. A provider's
   * price is PulsePay's COST, and the two are not required to agree — measured 2026-09-07, 9PSB
   * prices DStv Compact at ₦19,000 and VTpass at ₦7,900 for the same bouquet. Deriving the customer
   * price from whichever provider happened to answer made the amount charged depend on availability,
   * and made a fallback look like a price change.
   *
   * ## Null means NOT PURCHASABLE, never "use the provider's price"
   *
   * A null here is not a gap to be filled from a provider catalogue. It means an operator has not
   * priced the product yet, and the storefront refuses to sell it (`RETAIL_PRICE_UNSET`). That is
   * deliberate and was chosen over the convenient alternative: a product that silently goes live at
   * a provider-derived price is how a bouquet gets sold at somebody else's margin without anybody
   * deciding to.
   */
  retailAmount: numeric("retail_amount", { precision: 12, scale: 2 }),
  sortOrder: integer("sort_order").default(0).notNull(),
  isActive: boolean("is_active").default(true).notNull(),
  isFeatured: boolean("is_featured").default(false).notNull(),
  metadata: jsonb("metadata"),
  archivedAt: timestamp("archived_at"),
  createdBy: varchar("created_by"),
  updatedBy: varchar("updated_by"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => [
  uniqueIndex("bill_catalogue_products_public_id_idx")
    .on(t.billerId, t.publicId)
    .where(sql`archived_at IS NULL`),
  index("bill_catalogue_products_storefront_idx").on(t.billerId, t.isActive, t.sortOrder),
  /** The featured rail's query, across every biller in a category. */
  index("bill_catalogue_products_featured_idx").on(t.isFeatured).where(sql`is_featured = true`),
]);

export type BillCatalogueProduct = typeof billCatalogueProducts.$inferSelect;

/**
 * How a PulsePay biller or product is addressed at a specific provider.
 *
 * ## Why mappings are rows and not columns on the product
 *
 * A product can be vendable at more than one provider, and which one is preferred is an operational
 * decision that changes without the storefront changing. Columns would mean one provider per
 * product and a migration to add the third.
 *
 * ## Why one table serves both levels
 *
 * A mapping targets EITHER a biller or a product, enforced by a CHECK. Electricity has no package
 * to address, so its mapping is biller-level and carries only `provider_biller_id`. Cable needs
 * both: the biller-level row supplies the provider's biller id and the product-level row supplies
 * the bouquet's vend code. Splitting these into two tables would duplicate `provider`, `priority`,
 * `is_active` and the audit columns for no gain, and would make "everything mapped for provider X"
 * a union query.
 *
 * ## What is NOT here
 *
 * No price. The provider owns the live price, and a stored one would become a second source of
 * truth the moment the provider changed it — which is the failure mode `bills.ts` already records
 * between two providers' cable catalogues (₦19,000 vs ₦7,900 for the same bouquet).
 */
export const billCatalogueProviderMappings = pgTable("bill_catalogue_provider_mappings", {
  id: serial("id").primaryKey(),
  /** psb | vtpass | flutterwave. Text, per the no-pgEnum convention; constrained by CHECK. */
  provider: varchar("provider", { length: 30 }).notNull(),
  billerId: integer("biller_id").references(() => billCatalogueBillers.id, { onDelete: "cascade" }),
  productId: integer("product_id").references(() => billCatalogueProducts.id, { onDelete: "cascade" }),
  /** The provider's own biller identifier — 9PSB's `CW-DSTV`, VTpass's `dstv`. */
  providerBillerId: varchar("provider_biller_id", { length: 120 }),
  /** The provider's vend code for this exact package — 9PSB's `itemId`, VTpass's `variation_code`. */
  providerProductCode: varchar("provider_product_code", { length: 120 }),
  /**
   * Lower wins. The order providers are tried in for this product, overriding the global chain.
   *
   * Left at the default for the overwhelming majority; it exists so a single bouquet that only one
   * provider can vend does not require reordering the chain for everything else.
   */
  priority: integer("priority").default(100).notNull(),
  isActive: boolean("is_active").default(true).notNull(),
  createdBy: varchar("created_by"),
  updatedBy: varchar("updated_by"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => [
  /*
   * Exactly one target. A row with both set would be ambiguous — does the code apply to the biller
   * or the product? — and a row with neither is unreachable configuration that reads as working.
   */
  check(
    "bill_catalogue_mapping_one_target",
    sql`(biller_id IS NOT NULL AND product_id IS NULL) OR (biller_id IS NULL AND product_id IS NOT NULL)`,
  ),
  check("bill_catalogue_mapping_provider_known", sql`provider IN ('psb', 'vtpass', 'flutterwave')`),
  /*
   * One ACTIVE mapping per (provider, target). Two would make "which code do we vend with?"
   * undecidable at the moment of a debit — the KAEDCO/AEDC collision expressed as a constraint.
   * Partial on `is_active` so a superseded mapping can be kept for history.
   */
  uniqueIndex("bill_catalogue_mapping_biller_idx")
    .on(t.provider, t.billerId)
    .where(sql`product_id IS NULL AND is_active = true`),
  uniqueIndex("bill_catalogue_mapping_product_idx")
    .on(t.provider, t.productId)
    .where(sql`product_id IS NOT NULL AND is_active = true`),
  index("bill_catalogue_mapping_lookup_idx").on(t.productId, t.isActive, t.priority),
]);

export type BillCatalogueProviderMapping = typeof billCatalogueProviderMappings.$inferSelect;

/** The providers a mapping may name. Text, per the no-pgEnum convention. */
export const BILL_CATALOGUE_PROVIDERS = ["psb", "vtpass", "flutterwave"] as const;
export type BillCatalogueProvider = (typeof BILL_CATALOGUE_PROVIDERS)[number];

/** The categories seeded at first run, matching `CatalogueKind`. */
export const BILL_CATALOGUE_CATEGORY_CABLE = "cable" as const;
export const BILL_CATALOGUE_CATEGORY_ELECTRICITY = "electricity" as const;



// ── Card reconciliation ──────────────────────────────────────────────────────

/**
 * A recorded disagreement about what a card holds.
 *
 * One OPEN row per card, not one per sweep: a drift that persists for a day is one incident
 * being re-observed, and a row per five-minute pass would bury it in its own repetitions.
 * `check_count` and `last_checked_at` carry the repetition instead.
 *
 * Nothing here resolves itself. `status` moves to RESOLVED only when a human says so, because
 * every value in this table is evidence that two systems disagree about customer money, and
 * the mechanism that would "clear" it automatically is the mechanism that caused the incident
 * this table exists for. See `cards/balanceDrift.ts`.
 */
export const cardBalanceDrift = pgTable("card_balance_drift", {
  id: serial("id").primaryKey(),
  cardId: text("card_id").notNull(),
  userId: varchar("user_id").notNull(),
  /** The issuer that holds the card. Null only for rows predating the provider column. */
  provider: text("provider"),
  currency: text("currency").notNull(),
  /** Every kind found on the latest observation, comma-separated. See `DriftKind`. */
  kinds: text("kinds").notNull(),
  severity: text("severity").notNull(),
  // ── The three figures, as observed. Never adjusted to agree. ───────────────
  providerBalance: numeric("provider_balance", { precision: 14, scale: 4 }),
  storedBalance: numeric("stored_balance", { precision: 14, scale: 4 }).notNull(),
  ledgerBalance: numeric("ledger_balance", { precision: 14, scale: 4 }).notNull(),
  pendingAmount: numeric("pending_amount", { precision: 14, scale: 4 }),
  feeTotal: numeric("fee_total", { precision: 14, scale: 4 }),
  /** Signed differences, stored so a report needs no arithmetic to be legible. */
  storedMinusProvider: numeric("stored_minus_provider", { precision: 14, scale: 4 }),
  storedMinusLedger: numeric("stored_minus_ledger", { precision: 14, scale: 4 }),
  /** Plain-language statement of the disagreement. */
  detail: text("detail"),
  /** `virtual_cards.status_synced_at` at detection — when the issuer was last believed. */
  lastProviderSyncAt: timestamp("last_provider_sync_at"),
  /** Ids of the card ledger rows in play, for the investigator. Never amounts. */
  relatedCardTransactionIds: text("related_card_transaction_ids"),
  /** OPEN | RESOLVED. There is no automatic transition to RESOLVED. */
  status: text("status").default("OPEN").notNull(),
  checkCount: integer("check_count").default(1).notNull(),
  firstDetectedAt: timestamp("first_detected_at").defaultNow().notNull(),
  lastCheckedAt: timestamp("last_checked_at").defaultNow().notNull(),
  resolvedAt: timestamp("resolved_at"),
  resolvedBy: varchar("resolved_by"),
  resolutionNote: text("resolution_note"),
}, (t) => [
  /*
   * One OPEN incident per card, enforced by the database rather than by a read-then-write.
   * The sweep runs on an interval and could overlap itself on a slow provider.
   */
  uniqueIndex("card_balance_drift_open_idx").on(t.cardId).where(sql`status = 'OPEN'`),
  index("card_balance_drift_status_idx").on(t.status, t.severity),
]);

export type CardBalanceDrift = typeof cardBalanceDrift.$inferSelect;

/**
 * WALLET_BALANCE_DRIFT — a wallet whose stored balance disagrees with its own ledger.
 *
 * The wallet analogue of `cardBalanceDrift`, and it exists for the ₦5,000 that left wallet 1
 * on 2026-08-01 with no transaction to account for it. A wallet has no external authority, so
 * the disagreement is between the stored balance and the running-balance snapshots on its own
 * ledger rows. See `wallet/balanceDrift.ts` for the rules and `wallet/driftSweep.ts` for the
 * I/O. Detection only: nothing here writes a balance or moves money.
 */
export const walletBalanceDrift = pgTable("wallet_balance_drift", {
  id: serial("id").primaryKey(),
  walletId: integer("wallet_id").notNull(),
  userId: varchar("user_id").notNull(),
  currency: text("currency").notNull(),
  /** Every kind on the latest observation, comma-separated. See `WalletDriftKind`. */
  kinds: text("kinds").notNull(),
  severity: text("severity").notNull(),
  // ── The figures, as observed. Never adjusted to agree. ─────────────────────
  storedBalance: numeric("stored_balance", { precision: 14, scale: 2 }).notNull(),
  /** Where the snapshot chain ends — the balance the ledger implies. */
  ledgerHead: numeric("ledger_head", { precision: 14, scale: 2 }),
  storedMinusLedgerHead: numeric("stored_minus_ledger_head", { precision: 14, scale: 2 }),
  /** Net money the ledger cannot explain, signed. Positive: unbacked surplus. */
  netUnexplained: numeric("net_unexplained", { precision: 14, scale: 2 }),
  /** How many continuity breaks were found on the latest observation. */
  breakCount: integer("break_count").notNull().default(0),
  /** How many rows had inconsistent internal arithmetic. */
  arithmeticFaultCount: integer("arithmetic_fault_count").notNull().default(0),
  /** Plain-language statement of every disagreement found. */
  detail: text("detail"),
  /** Ids of the ledger rows straddling each break, for the investigator. Never amounts. */
  relatedTransactionIds: text("related_transaction_ids"),
  /** OPEN | RESOLVED. There is no automatic transition to RESOLVED. */
  status: text("status").default("OPEN").notNull(),
  checkCount: integer("check_count").default(1).notNull(),
  firstDetectedAt: timestamp("first_detected_at").defaultNow().notNull(),
  lastCheckedAt: timestamp("last_checked_at").defaultNow().notNull(),
  resolvedAt: timestamp("resolved_at"),
  resolvedBy: varchar("resolved_by"),
  resolutionNote: text("resolution_note"),
}, (t) => [
  /*
   * One OPEN incident per wallet, enforced by the database. The sweep runs on an interval
   * and can overlap itself, so "check then insert" would produce duplicates for one finding.
   */
  uniqueIndex("wallet_balance_drift_open_idx").on(t.walletId).where(sql`status = 'OPEN'`),
  index("wallet_balance_drift_status_idx").on(t.status, t.severity),
]);

export type WalletBalanceDrift = typeof walletBalanceDrift.$inferSelect;

/**
 * A discrepancy found by the double-entry journal's own verification.
 *
 * `wallet_balance_drift` above compares one wallet's stored balance against its own snapshot
 * trajectory. This is the other half: whether the JOURNAL is internally coherent and agrees
 * with the wallets — trial balance, the balance cache, per-wallet agreement, negative derived
 * customer positions, one-legged internal transfers, and rows the poster could not place.
 *
 * It exists because verification previously ran once at boot and produced a single
 * `logger.error`. A discrepancy in a book of record is not a log line; it is a work item, and
 * the ₦5,000 continuity break stayed open for five days precisely because nothing turned it
 * into one. Same shape as the drift table for the same reasons: findings only, never a
 * correction, and only a human closes one.
 *
 * One OPEN incident per `kind`, not per journal: a cache drift and a negative customer balance
 * are different investigations, and resolving one must not hide the other.
 */
export const ledgerVerificationIncident = pgTable("ledger_verification_incident", {
  id: serial("id").primaryKey(),
  /**
   * Which invariant failed. See `LEDGER_INCIDENT_KINDS` in `ledgerVerifySweep.ts`:
   * TRIAL_BALANCE_CORRUPT | CACHE_DRIFT | WALLET_DISAGREEMENT |
   * NEGATIVE_CUSTOMER_BALANCE | ONE_LEGGED_TRANSFER | UNPOSTABLE_ROWS
   */
  kind: text("kind").notNull(),
  severity: text("severity").notNull(),
  // ── The figures, as observed. Never adjusted to agree. ──────────────────────
  /** How many accounts/wallets/rows are implicated on the latest observation. */
  affectedCount: integer("affected_count").notNull().default(0),
  /** The money implicated, in kobo, signed. Null when the finding is not an amount. */
  amountMinor: numeric("amount_minor", { precision: 20, scale: 0 }),
  /** Journal size when the finding was made, so an investigator knows the scale it sat in. */
  entryCount: integer("entry_count"),
  /** Plain-language statement of the disagreement, from `describeVerification`. */
  detail: text("detail"),
  /** Account codes or wallet ids implicated, capped. Never amounts. */
  relatedRefs: text("related_refs"),
  /** OPEN | RESOLVED. There is no automatic transition to RESOLVED. */
  status: text("status").default("OPEN").notNull(),
  checkCount: integer("check_count").default(1).notNull(),
  firstDetectedAt: timestamp("first_detected_at").defaultNow().notNull(),
  lastCheckedAt: timestamp("last_checked_at").defaultNow().notNull(),
  resolvedAt: timestamp("resolved_at"),
  resolvedBy: varchar("resolved_by"),
  resolutionNote: text("resolution_note"),
}, (t) => [
  /*
   * One OPEN incident per kind, enforced by the database. The sweep runs on a timer, can
   * overlap itself, and runs on EVERY app instance — there is no leader election anywhere in
   * this repository — so "check then insert" would produce one row per replica per pass.
   */
  uniqueIndex("ledger_verification_incident_open_idx").on(t.kind).where(sql`status = 'OPEN'`),
  index("ledger_verification_incident_status_idx").on(t.status, t.severity),
]);

export type LedgerVerificationIncident = typeof ledgerVerificationIncident.$inferSelect;

/**
 * A card funding whose outcome the issuer did not state at the time.
 *
 * Written only when the funding call leaves the outcome unresolved — this is a reconciliation
 * queue, not a second funding ledger. `card_transactions` remains the card's ledger.
 *
 * It exists because the indeterminate state previously lived only in a `security_events` row
 * whose payload was prose: no attempts counter, no provider identifiers, no SLA timestamp,
 * and nothing a reconciler could claim. Five of those accumulated unresolved.
 *
 * Deliberately mirrors `card_withdrawals`, which is the shape that already works for the
 * other direction. See `cards/fundingVerdict.ts` for the decision rules.
 */
export const cardFundingReconciliation = pgTable("card_funding_reconciliation", {
  id: serial("id").primaryKey(),
  cardId: text("card_id").notNull(),
  userId: varchar("user_id").notNull(),
  provider: text("provider"),
  /**
   * WHICH KIND of unresolved issuer credit this row describes.
   *
   * CUSTOMER_FUNDING — a customer paid naira for it, and every verdict the sweep can reach is
   * about that money: tell the customer, or return their naira.
   * CARD_REFUND — an administrator gave a card charge back onto the card. Nobody paid naira for
   * it, nobody is waiting on a notification, and the money that would be "returned" was never
   * taken. Applying a customer-funding verdict to one of these would notify a customer about a
   * top-up they never made and could refund a wallet that was never debited, so the kind is
   * recorded on the row rather than inferred from which columns happen to be null.
   */
  operationKind: text("operation_kind").default("CUSTOMER_FUNDING").notNull(),
  /** Amount in the CARD's currency, as instructed to the issuer. */
  amount: numeric("amount", { precision: 14, scale: 4 }).notNull(),
  currency: text("currency").notNull(),
  /**
   * Naira actually debited from the wallet — what a refund would return.
   *
   * NULLABLE, because a card refund crosses no currency and has no naira leg at all. Requiring a
   * figure here would force one to be invented for those rows, and an invented naira amount on a
   * reconciliation queue is the number somebody would later refund.
   */
  amountNgn: numeric("amount_ngn", { precision: 14, scale: 2 }),
  /** The wallet debit this funding paid for, so a refund is linked, not inferred. */
  walletTransactionId: integer("wallet_transaction_id"),
  /**
   * The `card_transactions` observation this row was written alongside.
   *
   * Without it, closing a row by hand means finding the ledger line by amount and time, which is
   * exactly the matching this whole path refuses to do with money. The link is recorded when the
   * evidence is written, so resolution reads it instead of guessing.
   */
  observationCardTransactionId: integer("observation_card_transaction_id"),
  /**
   * For a CARD_REFUND, the original charge that was claimed and must stay claimed.
   *
   * The claim on that charge is the only thing preventing a second refund of the same money, so
   * whoever resolves this row has to be able to see which charge is being held — and must never
   * release it because the issuer said the credit settled.
   */
  sourceCardTransactionId: integer("source_card_transaction_id"),
  /** The administrator who asked for it, so an operator-initiated row is not read as a customer's. */
  requestedBy: varchar("requested_by"),
  /**
   * FX spread that was earned but deliberately NOT yet booked to `platform_revenue`.
   *
   * The no-identity funding branch returns before the revenue write, because booking revenue on a
   * credit whose identity is unproven would report income for money that may not have moved. The
   * figure is parked here so it is recoverable at resolution rather than silently lost.
   */
  pendingFxSpreadNgn: numeric("pending_fx_spread_ngn", { precision: 14, scale: 2 }),
  /**
   * The issuer's identifiers, when it sent them. These are what make verification
   * deterministic rather than a match on amount and time — see `fundSettlement.ts`.
   */
  providerTransactionId: text("provider_transaction_id"),
  providerReference: text("provider_reference"),
  /** The issuer's own words at the time of the call. */
  providerStatusAtCall: text("provider_status_at_call"),
  reasonAtCall: text("reason_at_call"),
  /**
   * PENDING — awaiting verification. SWEEPABLE.
   * NEEDS_REVIEW — outlived its SLA with no verdict. A human decides, and the sweep keeps asking.
   *   SWEEPABLE.
   * SETTLED_SUCCESS — the issuer confirmed it applied.
   * REFUND_REQUIRED — provably did not happen; awaiting an approved refund.
   * MANUAL_REVIEW — never sweepable, by any release. A human resolves it against issuer evidence.
   * RESOLVED — closed by a human.
   *
   * ## MANUAL_REVIEW, and why the status carries the guarantee rather than the sweep
   *
   * Every `operation_kind = 'CARD_REFUND'` row is BORN in `MANUAL_REVIEW`. The sweep in
   * `cards/fundingReconciler.ts` also filters on `operation_kind`, but that predicate is only true
   * of code that is deployed: during a rolling deploy the previous release's sweep is still running,
   * and it selected `status IN ('PENDING','NEEDS_REVIEW')` with no kind filter at all. A refund row
   * becomes due sixty seconds after it is written, well inside the drain window, so an old instance
   * could have reached a customer-funding verdict on it — notifying a customer that a card they
   * never topped up had been funded, or setting REFUND_REQUIRED against naira nobody debited.
   *
   * A status outside every sweep's `IN (...)` list cannot be claimed by any version of the sweep, so
   * the guarantee is structural rather than a matter of deploy timing. It is deliberately NOT
   * `NEEDS_REVIEW`: that one IS selected, and means "this has an SLA and outlived it".
   *
   * These rows are still returned to administrators — the reconciliation read applies no status
   * filter and sorts MANUAL_REVIEW with the other rows that need attention. See docs/releasing.md
   * §4a for how one is closed.
   */
  status: text("status").default("PENDING").notNull(),
  /** The last verdict the provider gave. See `ProviderFundingVerdict`. */
  providerVerdict: text("provider_verdict"),
  verdictReason: text("verdict_reason"),
  attempts: integer("attempts").default(0).notNull(),
  nextAttemptAt: timestamp("next_attempt_at").defaultNow().notNull(),
  lastCheckedAt: timestamp("last_checked_at"),
  lastError: text("last_error"),
  /** Set once, when the SLA is first breached, so alerting does not repeat forever. */
  slaBreachedAt: timestamp("sla_breached_at"),
  /** The `security_events` row raised at the time, so the alert can be closed with the record. */
  securityEventId: integer("security_event_id"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
  resolvedAt: timestamp("resolved_at"),
  resolvedBy: varchar("resolved_by"),
  resolutionNote: text("resolution_note"),
}, (t) => [
  /*
   * The work queue's only hot query: due rows, oldest first. Partial on the non-terminal
   * states so the index stays small as settled rows accumulate.
   */
  index("card_funding_recon_due_idx")
    .on(t.nextAttemptAt)
    .where(sql`status IN ('PENDING', 'NEEDS_REVIEW')`),
  index("card_funding_recon_card_idx").on(t.cardId, t.status),
  /*
   * One reconciliation row per issuer transaction id. A redelivery or a retried request that
   * reuses the identifier must not create a second claim on the same money.
   */
  uniqueIndex("card_funding_recon_provider_txn_idx")
    .on(t.providerTransactionId)
    .where(sql`provider_transaction_id IS NOT NULL`),
]);

export type CardFundingReconciliation = typeof cardFundingReconciliation.$inferSelect;


/**
 * Approved, ledger-derived reversals of card movement the issuer never took part in.
 *
 * ## Why a table and not just a wallet credit
 *
 * The ₦2,998 correction is a wallet credit, and a wallet credit is one INSERT. The reason it
 * gets a table of its own is that every property that makes it safe is a property of a
 * persisted row: the amount has to be derived and frozen before a human sees it, the human's
 * approval has to be recorded separately from the execution, and the whole thing has to be
 * impossible to run twice. None of that can live in the credit itself.
 *
 * ## The two independent guards against paying twice
 *
 *   1. `incident_ref` is UNIQUE. One incident, one proposal — a second `proposeReversal` for
 *      the same incident collides and returns the existing row instead of adding another.
 *   2. Execution CLAIMS the row with `SET status='EXECUTING' WHERE status='APPROVED'`. Two
 *      concurrent approvals produce one execution and one no-op, because only one UPDATE can
 *      match. See `cards/ledgerReversal.ts`.
 *
 * ## Why both derivations are stored
 *
 * `from_card_ledger` and `from_wallet_ledger` are computed by independent routes and must
 * agree. Keeping both on the row means an auditor can see WHY the figure was believed, and
 * execution can re-derive them and refuse if they have since diverged. A single stored total
 * would be an assertion; two totals and a boolean are evidence.
 */
export const cardLedgerReversals = pgTable("card_ledger_reversals", {
  id: serial("id").primaryKey(),
  cardId: text("card_id").notNull(),
  userId: varchar("user_id").notNull(),
  /** The wallet that receives the credit. Null blocks execution rather than guessing. */
  walletId: integer("wallet_id"),
  currency: text("currency").notNull(),
  /**
   * The idempotency key, UNIQUE. Names the incident this reversal settles — e.g.
   * `ngn-unbacked-2026-09-09:card_nHfPo6M13UmSuaT7hR8f`.
   */
  incidentRef: text("incident_ref").notNull(),
  reason: text("reason").notNull(),
  /** The ceiling, derived from the ledger at proposal time. */
  refundableAmount: numeric("refundable_amount", { precision: 14, scale: 2 }).notNull(),
  /** What will actually be credited. Never allowed to exceed `refundable_amount`. */
  amount: numeric("amount", { precision: 14, scale: 2 }).notNull(),
  // ── The two independent derivations, kept as evidence ─────────────────────
  fromCardLedger: numeric("from_card_ledger", { precision: 14, scale: 2 }).notNull(),
  fromWalletLedger: numeric("from_wallet_ledger", { precision: 14, scale: 2 }).notNull(),
  routesAgree: boolean("routes_agree").notNull(),
  /** The arithmetic in words, so the figure is reviewable without a database session. */
  derivation: text("derivation").notNull(),
  /** Comma-separated `card_transactions.id` values this reverses. */
  relatedCardTransactionIds: text("related_card_transaction_ids"),
  /** Comma-separated `transactions.id` values the cross-check used. */
  relatedWalletTransactionIds: text("related_wallet_transaction_ids"),
  /** PROPOSED | APPROVED | EXECUTING | EXECUTED | REJECTED | BLOCKED | FAILED */
  status: text("status").notNull().default("PROPOSED"),
  /** Why it cannot proceed — set when the two ledgers disagree, or nothing is refundable. */
  blockedReason: text("blocked_reason"),
  proposedBy: varchar("proposed_by"),
  proposedAt: timestamp("proposed_at").defaultNow().notNull(),
  approvedBy: varchar("approved_by"),
  approvedAt: timestamp("approved_at"),
  rejectedBy: varchar("rejected_by"),
  rejectedAt: timestamp("rejected_at"),
  executedBy: varchar("executed_by"),
  executedAt: timestamp("executed_at"),
  /** The wallet credit this produced — the link from correction back to money. */
  walletTransactionId: integer("wallet_transaction_id"),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => [
  uniqueIndex("card_ledger_reversals_incident_ref_key").on(t.incidentRef),
  index("card_ledger_reversals_status_idx").on(t.status),
  index("card_ledger_reversals_card_idx").on(t.cardId),
]);

export type CardLedgerReversal = typeof cardLedgerReversals.$inferSelect;


// ── Files a CUSTOMER attached to their own report ──────────────────────────
//
// Separate from `support_ticket_attachments`, which is metadata about inbound EMAIL attachments
// held by the email provider. These bytes are PulsePay's: stored through StorageService under
// `support-attachments/<user>/`, and served only to the ticket's owner (scoped to ticket AND
// user) or to staff. Images and PDFs only, content-sniffed, 5 MB each, five per ticket.
export const supportTicketUploads = pgTable("support_ticket_uploads", {
  id: serial("id").primaryKey(),
  ticketId: integer("ticket_id").notNull(),
  userId: varchar("user_id").notNull(),
  storageKey: text("storage_key").notNull(),
  filename: text("filename").notNull(),
  contentType: text("content_type").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({
  byTicket: index("support_ticket_uploads_ticket_idx").on(t.ticketId),
}));

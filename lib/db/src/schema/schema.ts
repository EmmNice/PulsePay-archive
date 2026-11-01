import { pgTable, uuid, text, serial, integer, boolean, timestamp, numeric, varchar, jsonb, uniqueIndex, index, check, date } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { users } from "./models/auth";
import { relations, sql } from "drizzle-orm";

export * from "./models/auth";
export * from "./models/chat";

export const wallets = pgTable("wallets", {
  id: serial("id").primaryKey(),
  userId: text("user_id").notNull().unique().references(() => users.id),
  balance: numeric("balance", { precision: 10, scale: 2 }).default("0.00").notNull(),
  currency: text("currency").default("NGN").notNull(),
});

// Ledger reads filter `from_wallet_id = $1 OR to_wallet_id = $1` and order by `created_at DESC`
// (see `walletStatementScope` in storage.ts). The indexes at the bottom serve that query.
export const transactions = pgTable("transactions", {
  id: serial("id").primaryKey(),
  // Immutable public reference for every ledger row (audit + reconciliation).
  walletTransactionReference: uuid("wallet_transaction_reference").defaultRandom().notNull().unique(),
  // Provider-side reference from whichever gateway handled the movement
  // (9PSB transactionId, Flutterwave flw_ref, internal REFUND-<id>).
  gatewayTransactionReference: text("gateway_transaction_reference"),
  fromWalletId: integer("from_wallet_id").references(() => wallets.id),
  toWalletId: integer("to_wallet_id").references(() => wallets.id),
  amount: numeric("amount", { precision: 10, scale: 2 }).notNull(),
  // Running-balance snapshots captured atomically inside the wallet mutation.
  availableBalanceBefore: numeric("available_balance_before", { precision: 12, scale: 2 }),
  availableBalanceAfter: numeric("available_balance_after", { precision: 12, scale: 2 }),
  // Business category (funding, transfer, airtime, ...), kept for backward compatibility.
  type: text("type").notNull(),
  // Normalized money direction: 'CREDIT' | 'DEBIT'.
  direction: text("direction"),
  status: text("status").default("completed").notNull(),
  note: text("note"),
  createdAt: timestamp("created_at").defaultNow(),
  assignedAdminId: text("assigned_admin_id"),
  transferNote: text("transfer_note"),
  /**
   * Which bill provider handled this vend. NULL for non-bills and bills older than this column.
   * Reconcilers use it to find their own rows, because a VTpass `request_id` embeds the
   * Africa/Lagos send date and cannot be recomputed from the transaction id later.
   */
  billProvider: text("bill_provider"),
  /**
   * Reconciliation state: `REQUIRED | RESOLVED | EXCEPTION`, or NULL if never needed.
   * Separate from the customer-facing `status`; this is the operator's view of the row.
   * Unresolved bills are flagged here rather than refunded on a timeout, because a 9PSB vend
   * can take 18-45s and still succeed. See api-server/src/migrate_reconciliation.ts.
   */
  reconciliationStatus: text("reconciliation_status"),
  /** When the provider was last asked about this row. */
  lastRequeryAt: timestamp("last_requery_at"),
  /** Number of requeries so far. Drives backoff. */
  requeryAttempts: integer("requery_attempts").notNull().default(0),
  /**
   * The provider's own last reported status, verbatim. `status` is our interpretation of it.
   * Kept as evidence after the provider's records age out (VTpass request ids embed the send date).
   */
  providerStatus: text("provider_status"),
  /** Why a human is being asked to look, in words rather than a code. */
  reconciliationNote: text("reconciliation_note"),
  /**
   * The prepaid electricity token, verbatim. TEXT because leading zeros are significant.
   * Set by whichever arrives first, the purchase reply or 9PSB's `meterToken` webhook, and never
   * overwritten. See api-server/src/migrate_meter_token.ts.
   */
  meterToken: text("meter_token"),
  /** When the token arrived, which for a webhook-settled vend is well after `createdAt`. */
  meterTokenAt: timestamp("meter_token_at"),
}, (t) => ({
  /**
   * The customer's ledger in read order. Two indexes, not one composite, because the query is
   * an OR over two columns and PostgreSQL combines them with a BitmapOr. `created_at DESC`
   * lets the scan satisfy the sort.
   */
  walletHistoryOutgoing: index("transactions_from_wallet_created_idx")
    .on(t.fromWalletId, t.createdAt.desc()),
  walletHistoryIncoming: index("transactions_to_wallet_created_idx")
    .on(t.toWalletId, t.createdAt.desc()),
  /** Serves the reconciliation sweeps in `psb-bills.ts` and the pending-transfer cron (status + age). */
  statusAge: index("transactions_status_created_idx").on(t.status, t.createdAt),
}));

/*
 * A standing instruction to debit a wallet on a cycle. The billing columns record dunning
 * state, whether a cycle was already charged, and a terminal state for abandoned mandates.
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
   * Lifecycle state: ACTIVE, PAST_DUE (charge failed, retries scheduled), PAUSED (stopped by the
   * customer, resumable), SUSPENDED (retries exhausted, resumable) or CANCELLED.
   * PAUSED is a customer choice and must never be shown as a failure; SUSPENDED is.
   * `isActive` is kept in step (false for PAUSED, SUSPENDED and CANCELLED) because existing queries read it.
   */
  status: text("status").default("ACTIVE").notNull(),
  /** When the customer paused it. Null unless `status = 'PAUSED'`. Support/dispute evidence. */
  pausedAt: timestamp("paused_at"),

  /*
   * The mandate: the customer's recorded consent for background debits. It is evidence plus a
   * ceiling, not a stored token, so there is no replayable credential to leak or rotate.
   */
  /** When the customer authorised this mandate. Null only on rows predating it. */
  authorisedAt: timestamp("authorised_at"),
  /** How the customer authorised it: `pin` | `biometric` | `webauthn`. */
  authorisationMethod: text("authorisation_method"),
  /**
   * The most this mandate may debit in one cycle, set from the amount shown when authorising.
   * A cycle that would exceed it is refused and the customer asked to re-authorise.
   */
  authorisedMaxAmount: numeric("authorised_max_amount", { precision: 12, scale: 2 }),

  /**
   * The cycle already warned about, as `YYYY-MM-DD`. Stops the hourly pre-debit sweep re-warning,
   * and is keyed by cycle so retries, restarts and other instances agree.
   */
  lastWarnedCycleKey: text("last_warned_cycle_key"),

  /** Consecutive failed charges for the current cycle. Reset on success. */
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
   * The cycle being billed, as `YYYY-MM-DD` of its due date. This is the idempotency key: a
   * partial unique index allows one CHARGED `subscription_billing_attempts` row per key.
   */
  currentCycleKey: text("current_cycle_key"),
  updatedAt: timestamp("updated_at").defaultNow(),

  /*
   * Delivery target. Null means debit only (e.g. rent), which is a supported state.
   * Never inferred from `name`. `billerParams` differs per biller, so it is jsonb, read back as
   * untrusted and narrowed by `resolveBillerTarget` (subscriptions/billerTarget.ts).
   */
  billerKind: text("biller_kind"),
  billerParams: jsonb("biller_params"),
});

/**
 * Append-only log of every automated billing attempt, successful or not.
 * `transactionId` links a CHARGED row to the ledger entry it produced.
 */
export const subscriptionBillingAttempts = pgTable(
  "subscription_billing_attempts",
  {
    id: serial("id").primaryKey(),
    subscriptionId: integer("subscription_id").notNull(),
    walletId: integer("wallet_id").notNull(),
    /** `YYYY-MM-DD` of the cycle's due date. See subscriptions.currentCycleKey. */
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
     * Delivery state, separate from `outcome` because CHARGED with a failed delivery is money
     * taken for nothing. null: no biller target. pending: charged, delivery not confirmed (needs
     * an operator if stuck). delivered: provider confirmed. processing: accepted, never refunded,
     * owned by the bill reconciler. refunded: provider confirmed failure. unresolved: no valid
     * delivery could be built, charge reversed.
     */
    deliveryStatus: text("delivery_status"),
    /** The provider's own reference for the vend, for support and reconciliation. */
    deliveryRef: text("delivery_ref"),
    /** Why delivery ended the way it did. Shown to the customer. */
    deliveryDetail: text("delivery_detail"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("subscription_billing_attempts_sub_idx").on(table.subscriptionId, table.createdAt),
    index("subscription_billing_attempts_outcome_idx").on(table.outcome, table.createdAt),
  ],
);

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

// Dedicated NUBAN per user, provisioned via 9PSB. The provider is an explicit column;
// never infer it from `bank_name`, which is a provider-supplied display field.
// Retired Monnify rows hold shared collection accounts that do not identify one customer.
export const virtualAccounts = pgTable("virtual_accounts", {
  id: serial("id").primaryKey(),
  userId: varchar("user_id").notNull().references(() => users.id),
  accountReference: text("account_reference").notNull().unique(),
  accountName: text("account_name").notNull(),
  // The provider may return multiple bank accounts; store the primary one.
  accountNumber: text("account_number").notNull(),
  bankName: text("bank_name").notNull(),
  bankCode: text("bank_code"),
  /**
   * The integration that opened this account: "psb" or "legacy" (Monnify/Wema). Authoritative.
   * Compare against `VIRTUAL_ACCOUNT_PROVIDER_PSB`, never infer from `bank_name`. Defaults to
   * "legacy" so a row inserted without a provider is never shown to a customer.
   * `migrate_virtual_account_provider.ts` backfills existing rows.
   */
  provider: text("provider").notNull().default("legacy"),
  /**
   * The KYC tier 9PSB reports for this wallet, mirrored verbatim from `wallet_enquiry` (e.g. `"1"`).
   * Distinct from `users.kyc_tier`, the tier PulsePay grants; the two can diverge.
   * NULL means not yet checked; see `provider_tier_checked_at`.
   */
  providerTier: text("provider_tier"),
  providerTierCheckedAt: timestamp("provider_tier_checked_at"),
  /**
   * The tier of the last upgrade request submitted to the provider. Distinguishes "requested,
   * awaiting answer" from "never requested".
   */
  providerUpgradeRequestedTier: text("provider_upgrade_requested_tier"),
  providerUpgradeRequestedAt: timestamp("provider_upgrade_requested_at"),
  // All accounts JSON. 9PSB returns one wallet, so provisioning writes a single-element array;
  // a multi-element value is legacy Monnify data.
  allAccounts: text("all_accounts"), // JSON string
  // Monnify-only; 9PSB provisioning writes null, so a non-null value marks a legacy row.
  contractCode: text("contract_code"),
  currencyCode: text("currency_code").default("NGN"),
  isActive: boolean("is_active").default(true).notNull(),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => ({
  /**
   * No two active accounts may share a NUBAN. Partial so retired rows, kept as financial
   * evidence, may duplicate a reissued number.
   */
  uniqueActiveAccountNumber: uniqueIndex("virtual_accounts_active_account_number_idx")
    .on(t.accountNumber)
    .where(sql`${t.isActive}`),

  /**
   * One active funding account per customer. Provisioning retries, BVN wallet adoption and the
   * admin repair tool all insert here with different numbers, so this stops a customer having
   * two live rows. Partial on `is_active` so replaced rows stay as evidence.
   */
  uniqueActiveUser: uniqueIndex("virtual_accounts_active_user_idx")
    .on(t.userId)
    .where(sql`${t.isActive}`),
}));

/** Provider identifier for accounts opened by 9PSB, the only approved virtual-account provisioner. */
export const VIRTUAL_ACCOUNT_PROVIDER_PSB = "psb" as const;

/**
 * Marks an account from a retired integration (Monnify/Wema). Kept for reconciliation, audit and
 * regulatory history; never shown to a customer or used to attribute money.
 */
export const VIRTUAL_ACCOUNT_PROVIDER_LEGACY = "legacy" as const;

// External disbursements via 9PSB.
export const bankTransfers = pgTable("bank_transfers", {
  id: serial("id").primaryKey(),
  userId: varchar("user_id").notNull().references(() => users.id),
  walletId: integer("wallet_id").notNull().references(() => wallets.id),
  amount: numeric("amount", { precision: 10, scale: 2 }).notNull(),
  // Always computed by pricing.applyTransferFee() and supplied on insert; the default is zero
  // so a writer that forgets never invents a fee.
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
   * The random, non-sequential reference shown to the customer. `PP-XFER-<id>` exposes the
   * transfer count, so new rows send this value to 9PSB and store it in `gateway_reference`.
   * `PP-XFER-<id>` remains only the ledger-to-transfer join. See `transfers/publicReference.ts`.
   */
  publicReference: text("public_reference"),
  /**
   * The wallet credit that refunded this transfer, if any. Unique, so one credit cannot refund
   * two transfers. Matching refunds by amount is unreliable; use this link.
   */
  refundTransactionId: integer("refund_transaction_id"),
  // Refunds are never auto-credited: a failed transfer is flagged REQUESTED and an admin
  // must approve before the wallet is credited.
  refundStatus: text("refund_status"), // null | REQUESTED | REFUNDED | REJECTED
  refundReason: text("refund_reason"),
  /**
   * Who requested the refund; NULL means system-initiated (reconciler, confirmed provider
   * failure, 9PSB reversal webhook). Lets `approveTransferRefund` enforce that the approver is
   * not the requester. System refunds may be approved by any authorised admin.
   */
  refundRequestedBy: varchar("refund_requested_by"),
  refundRequestedAt: timestamp("refund_requested_at"),
  refundActionedBy: varchar("refund_actioned_by"),
  refundActionedAt: timestamp("refund_actioned_at"),
  /**
   * When the reconciler first raised this transfer as stuck, so it is raised once across
   * restarts and deploys. NULL means never escalated.
   */
  stuckEscalatedAt: timestamp("stuck_escalated_at"),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => ({
  /** The customer's transfer history. */
  byUser: index("bank_transfers_user_created_idx").on(t.userId, t.createdAt.desc()),
  /** The stale-pending reconciliation sweep, which runs on a timer over the whole table. */
  statusAge: index("bank_transfers_status_created_idx").on(t.status, t.createdAt),
  /** Partial unique indexes: both columns are nullable and only present values must be unique. */
  uniquePublicReference: uniqueIndex("bank_transfers_public_reference_key")
    .on(t.publicReference)
    .where(sql`public_reference IS NOT NULL`),
  uniqueRefundTransaction: uniqueIndex("bank_transfers_refund_txn_key")
    .on(t.refundTransactionId)
    .where(sql`refund_transaction_id IS NOT NULL`),
}));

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
   * PulsePay's view of the card. Settled: active | frozen | terminated.
   * Pending: freeze_pending | unfreeze_pending | termination_pending, used until the issuer
   * confirms the action. `isUsable()` in api-server/src/cards/status.ts treats pending as unusable.
   */
  status: text("status").default("active").notNull(),
  /** Confidence that `status` matches the issuer: CONFIRMED | PENDING | FAILED | UNKNOWN. */
  syncStatus: text("sync_status").default("CONFIRMED").notNull(),
  /** Attempts made to settle the current pending operation. Drives backoff. */
  syncAttempts: integer("sync_attempts").default(0).notNull(),
  /** Last provider error, so an admin can see why sync failed. */
  syncLastError: text("sync_last_error"),
  /** Earliest time the reconciler should retry. */
  syncNextRetryAt: timestamp("sync_next_retry_at"),
  /** The outstanding issuer operation, e.g. "POST /cards/{id}/block". */
  pendingOperation: text("pending_operation"),
  /**
   * Why the card is not active: CUSTOMER | ADMIN_RISK | FRAUD_ENGINE | NSF | PIN_LOCKOUT |
   * DEVICE_COMPROMISE | ISSUER. Decides whether the customer may lift the freeze themselves;
   * a fraud freeze must not be liftable by the session that triggered it.
   */
  freezeReason: text("freeze_reason"),
  /** userId or adminId that caused the current non-active state. */
  frozenBy: text("frozen_by"),
  frozenAt: timestamp("frozen_at"),
  /**
   * Consecutive protection-eligible declines, reset by a successful funding. Unlike the
   * rolling-window count in `card_failures`, this is a streak that a top-up resets.
   * Drives the freeze (first decline) and admin review (third).
   */
  consecutiveDeclines: integer("consecutive_declines").default(0).notNull(),
  /**
   * When the decline streak reached the review threshold; null once it resets.
   * The card is not auto-terminated: a frozen card still pays the maintenance fee
   * (`MAINTENANCE_ELIGIBLE_STATUSES`), so a human decides.
   */
  declineReviewRequiredAt: timestamp("decline_review_required_at"),
  nsfDay: integer("nsf_day").default(0).notNull(), // 0=ok, 1=Day1-email, 3=Day3, 7=Day7, 14=Day14-frozen, 30=terminated
  // When the last maintenance cycle was claimed. The price is set in
  // `card_settings.card_maintenance_fee_usd`.
  lastMaintenanceDate: timestamp("last_maintenance_date"),
  alertsEnabled: boolean("alerts_enabled").default(true).notNull(), // per-card Transaction Alerts toggle
  /*
   * PAN is stored encrypted (AES-256-GCM, key from KYC_ENCRYPTION_KEY, never in this database or
   * the browser) and decrypted only in the owner-only, rate-limited /reveal handler.
   * CVV is never stored (PCI DSS). `card_cvv` is a tombstone nulled by the PCI migration.
   */
  fullCardNumberEncrypted: text("full_card_number_encrypted"),
  /** @deprecated plaintext PAN, migrated to fullCardNumberEncrypted and nulled. Do not read or write. */
  fullCardNumber: text("full_card_number"),
  /** @deprecated CVV must never be stored (PCI DSS). Nulled by migration; do not write. */
  cardCvv: text("card_cvv"),
  cardPinHash: text("card_pin_hash"),           // bcrypt hash of 4-digit card PIN for POS/ATM
  onlinePaymentsEnabled: boolean("online_payments_enabled").default(true).notNull(), // toggle online/e-commerce payments
  contactlessEnabled: boolean("contactless_enabled").default(true).notNull(),        // tap-to-pay toggle
  spendingLimitUsd: numeric("spending_limit_usd", { precision: 10, scale: 2 }),     // per-transaction USD limit (null = no limit)
  cardPinAttempts: integer("card_pin_attempts").default(0).notNull(),               // wrong PIN counter (max 3 → freeze)
  createdAt: timestamp("created_at").defaultNow(),
  // The issuer has no record deletion; termination is DELETE /cards/{id} and is final. The row is
  // kept for reconciliation, chargebacks and audit. archivedAt is set only on terminated cards to
  // hide them from the customer's list, and says nothing to the provider.
  archivedAt: timestamp("archived_at"),
  providerStatus: text("provider_status"), // last status string the provider reported, verbatim
  statusSyncedAt: timestamp("status_synced_at"), // when provider status was last confirmed
  /**
   * The provider's event time for the stored balance, not when we received it. Swerv sends
   * `card.updated` and `card.transaction` milliseconds apart with no ordering guarantee, so the
   * balance write refuses a delivery older than this instead of rolling the balance back.
   */
  balanceSyncedAt: timestamp("balance_synced_at"),
  /**
   * The issuer that holds this card: `the issuer` | `swerv` | `psb`. Set at issuance and never
   * changed, so moving a currency to a new issuer does not re-address existing cards.
   * NULL means issued before this column; callers fall back to resolving by currency.
   * `MOCK-`/`PENDING-` cards stay NULL, as `lifecycle.isProviderBackedCard` assumes.
   */
  provider: text("provider"),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (t) => ({
  /** GET /api/cards. */
  byUser: index("virtual_cards_user_created_idx").on(t.userId, t.createdAt.desc()),
  /** Reconciliation and admin views that sweep one issuer's estate. */
  byProvider: index("virtual_cards_provider_idx").on(t.provider),
}));

/**
 * A PulsePay user's identity at a card issuer, keyed (user_id, provider) → provider_customer_id.
 * This is the only place an issuer identity lives; the old vendor-named columns on `users` are
 * unread and kept for audit. No FK to `users`, so adapter and webhook writes cannot fail on a
 * race with account deletion; an orphaned row is inert.
 */
export const providerCustomers = pgTable("provider_customers", {
  id: serial("id").primaryKey(),
  userId: varchar("user_id").notNull(),
  /** `the issuer` | `swerv` | `psb`. Matches ProviderName. */
  provider: text("provider").notNull(),
  /** The id this user has at that provider. */
  providerCustomerId: text("provider_customer_id").notNull(),
  /** Provider-reported status, verbatim. Null when never reported. */
  status: text("status"),
  /** Provider-reported KYC tier, verbatim. Null when the provider has no tiers. */
  tier: text("tier"),
  /**
   * The highest PulsePay KYC tier successfully synced to this provider. Our record of what we sent,
   * distinct from the provider's verbatim `status`/`tier`; card eligibility needs both.
   */
  syncedKycTier: integer("synced_kyc_tier"),
  /**
   * Whether the provider considers this customer ready for a card, derived from its status/tier
   * rather than assumed from a submission. Null means not yet known.
   */
  cardEligible: boolean("card_eligible"),
  /** When the provider last told us something about this customer. */
  lastSyncedAt: timestamp("last_synced_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => ({
  /**
   * One identity per user per provider. Also the concurrency control: `saveProviderCustomer`
   * upserts on `(user_id, provider)`, so concurrent card creations cannot create two customers.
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
 * Outbox for syncing approved KYC tiers to a card provider ahead of card issuance, so a provider
 * outage cannot fail the tier approval and every attempt is durable, retryable and observable.
 * `UNIQUE (user_id, provider, tier)` makes enqueueing idempotent, since the 9PSB webhook and the
 * hourly reconciler can both observe one approval. No KYC data is stored; the payload is rebuilt
 * from `users` at send time.
 */
export const cardKycSync = pgTable("card_kyc_sync", {
  id: serial("id").primaryKey(),
  userId: varchar("user_id").notNull(),
  /** `swerv` | `the issuer`. Matches ProviderName. */
  provider: text("provider").notNull(),
  /** The PulsePay KYC tier that was approved and is being synced (1, 2 or 3). */
  tier: integer("tier").notNull(),
  /**
   * `pending`: due for an attempt. `synced`: provider accepted. `failed`: retrying.
   * `abandoned`: attempt budget spent, needs an operator. `skipped`: not sent (e.g. provider not configured).
   */
  status: text("status").default("pending").notNull(),
  attempts: integer("attempts").default(0).notNull(),
  nextAttemptAt: timestamp("next_attempt_at").defaultNow().notNull(),
  /** Per-row claim. A crashed worker's lease expires and another worker can recover it. */
  claimToken: uuid("claim_token"),
  leaseExpiresAt: timestamp("lease_expires_at"),
  /** Set immediately before the non-idempotent full KYC provider call. */
  providerCallStartedAt: timestamp("provider_call_started_at"),
  /** Set only after that provider call returns acceptance. */
  providerAcceptedAt: timestamp("provider_accepted_at"),
  /** Distinct fence for non-idempotent customer creation; recovery never resubmits after start. */
  customerCreateStartedAt: timestamp("customer_create_started_at"),
  /** Set after the customer mapping has been durably persisted locally. */
  customerCreateAcceptedAt: timestamp("customer_create_accepted_at"),
  /** Absolute bound after which unresolved polling becomes operator review. */
  reviewAfter: timestamp("review_after"),
  /** Last failure reason. Never contains KYC data. */
  lastError: text("last_error"),
  /** What the provider was asked to do, for audit: e.g. `create_customer`, `submit_kyc_tier_2`. */
  operation: text("operation"),
  syncedAt: timestamp("synced_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => ({
  /** One sync per user per provider per tier. */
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
 * One failed or declined card authorisation, classified. Kept apart from the card ledger
 * because no money moved. `category` is PulsePay's classification of the provider's reason.
 * `billability` is set only from what Swerv reported (a charge or a `card.charges` event); UNKNOWN
 * asserts no fee. `countsTowardsProtection` is stored so config changes cannot rewrite history.
 * `UNIQUE (provider, provider_event_key)` stops a redelivered webhook charging or freezing twice.
 */
export const cardFailures = pgTable("card_failures", {
  id: serial("id").primaryKey(),
  cardId: text("card_id").notNull(),
  userId: varchar("user_id").notNull(),
  provider: text("provider").notNull(),
  /** The provider's unique transaction id, the idempotency key. For Swerv this is `transaction_id`. */
  providerEventKey: text("provider_event_key").notNull(),
  /**
   * The provider's `reference` for the declined transaction, kept for reconciliation.
   * Swerv's `card.charges` event names neither this nor the transaction id (its `reference` is the
   * separate fee transaction), so an unattributable decline fee is absorbed by PulsePay.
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
  /** Idempotency: a redelivered webhook cannot create a second row. */
  uniqueProviderEvent: uniqueIndex("card_failures_provider_event_idx").on(
    t.provider,
    t.providerEventKey,
  ),
  /** The counter query: eligible failures for one card inside the window. */
  byCardWindow: index("card_failures_card_created_idx").on(t.cardId, t.createdAt.desc()),
  /** The recovery query: who owes what. */
  byOutstanding: index("card_failures_outstanding_idx").on(t.userId, t.recoveredAt),
  /**
   * Reconciliation by the provider's reference for the declined transaction.
   * `confirmFailureBillable` still matches on it in case Swerv exposes an originating id.
   */
  byProviderReference: index("card_failures_provider_reference_idx").on(
    t.provider,
    t.providerReference,
  ),
}));
export type CardFailure = typeof cardFailures.$inferSelect;

/**
 * A card withdrawal in flight. Swerv confirms withdrawals by a later `card.transaction` webhook,
 * so the card debit at authorisation is the hold and the wallet is credited only against a
 * confirmed row. The FX quote is locked at authorisation from `cards/fx.ts` and honoured at
 * confirmation, so a mid-flight rate change does not alter what the customer was told.
 */
export const cardWithdrawals = pgTable("card_withdrawals", {
  id: serial("id").primaryKey(),
  cardId: text("card_id").notNull(),
  userId: varchar("user_id").notNull(),
  /** The issuer that holds the card, so a legacy card is confirmed by its own provider. */
  provider: text("provider"),
  /** Amount taken off the card, in the card's currency. */
  amount: numeric("amount", { precision: 14, scale: 4 }).notNull(),
  currency: text("currency").notNull(),
  /**
   * The amount the provider's settling event reported. Swerv settles net of its withdrawal fee
   * (our cost), so this can be less than `amount`.
   */
  providerSettledAmount: numeric("provider_settled_amount", { precision: 14, scale: 4 }),
  /**
   * PENDING: card debited, awaiting provider. CONFIRMED: wallet credited. FAILED: hold released.
   * REVERSED: provider reversed a confirmed withdrawal. NEEDS_REVIEW: indeterminate; the hold is
   * kept because the money may have moved.
   */
  status: text("status").default("PENDING").notNull(),
  // The conversion, locked at authorisation.
  /** Wholesale NGN per unit of card currency. */
  fxBaseRate: numeric("fx_base_rate", { precision: 14, scale: 4 }),
  fxMarkupRate: numeric("fx_markup_rate", { precision: 10, scale: 6 }),
  /** Naira the amount is worth before the conversion fee. */
  grossNgn: numeric("gross_ngn", { precision: 14, scale: 2 }),
  /** The conversion fee, deducted from the proceeds rather than hidden in the rate. */
  feeNgn: numeric("fee_ngn", { precision: 14, scale: 2 }),
  /** What the customer receives on confirmation: gross − fee. */
  netNgn: numeric("net_ngn", { precision: 14, scale: 2 }).notNull(),
  /**
   * The issuer's transaction id from the withdraw response, written at authorisation (unlike
   * `providerRef`, written at confirmation). Swerv's settling `card.transaction` webhook carries the
   * same value in `transaction_id`. Nullable: some issuers return no id, and the row is inserted
   * before the issuer call, so matching prefers this column and falls back to card plus amount.
   */
  providerTransactionId: text("provider_transaction_id"),
  /** The provider's reference for the settling transaction. Known only on confirmation. */
  providerRef: text("provider_ref"),
  /**
   * The issuer's `transaction.reference` from the withdraw response, for reconciliation only.
   * Swerv advise correlating by `transaction.id`, so this is not matched on.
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
   * At most one in-flight withdrawal per card. Makes "no conflicting pending withdrawal" a
   * database guarantee, and keeps the card-plus-amount fallback match unambiguous while
   * `provider_transaction_id` can still be null.
   */
  onePendingPerCard: uniqueIndex("card_withdrawals_one_pending_per_card_idx")
    .on(t.cardId)
    .where(sql`status = 'PENDING'`),
  /** One provider reference confirms one withdrawal, so a redelivery cannot confirm two. */
  uniqueProviderRef: uniqueIndex("card_withdrawals_provider_ref_idx")
    .on(t.provider, t.providerRef)
    .where(sql`provider_ref IS NOT NULL`),
  /**
   * One issuer transaction belongs to one withdrawal, so one settlement cannot confirm two rows.
   * A violation means the issuer reused an id; the id stays null and the fallback match still works.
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
 * A recoverable debt a customer owes PulsePay, e.g. after a provider reverses a confirmed
 * withdrawal. Recovered from available funds now or from future credits; the wallet is never
 * forced negative and the loss is never silently written off. `amountNgn` and `fxBaseRate` pin
 * what was actually credited so recovery is not re-priced at today's rate; `amountUsd` is what
 * the provider reconciles against.
 */
export const cardObligations = pgTable("card_obligations", {
  id: serial("id").primaryKey(),
  userId: varchar("user_id").notNull(),
  /** WITHDRAWAL_REVERSAL today. */
  source: text("source").notNull(),
  /**
   * The source row, e.g. `card_withdrawals.id` for a reversal. Unique with `source`, so a
   * redelivered reversal webhook cannot create a second obligation.
   */
  sourceRef: text("source_ref").notNull(),
  cardId: text("card_id"),
  provider: text("provider"),
  /** The provider's reference for the reversing event, for reconciliation. */
  providerRef: text("provider_ref"),
  /** Human-readable reason. Required for every debit. */
  reason: text("reason").notNull(),
  /** The reversed amount in the card's currency, as the provider sees it. */
  amountUsd: numeric("amount_usd", { precision: 14, scale: 4 }),
  /** The naira actually credited to the customer; the authoritative debt. */
  amountNgn: numeric("amount_ngn", { precision: 14, scale: 2 }).notNull(),
  /** The rate the original credit used. Recovery honours it. */
  fxBaseRate: numeric("fx_base_rate", { precision: 14, scale: 4 }),
  recoveredNgn: numeric("recovered_ngn", { precision: 14, scale: 2 }).default("0.00").notNull(),
  /** Still owed, in naira. Stored rather than derived so the restriction check is one indexed predicate. */
  outstandingNgn: numeric("outstanding_ngn", { precision: 14, scale: 2 }).notNull(),
  /** OUTSTANDING | SETTLED | WRITTEN_OFF */
  status: text("status").default("OUTSTANDING").notNull(),
  /** Set by an admin who forgives the debt. Requires a reason; never automatic. */
  writtenOffBy: text("written_off_by"),
  settledAt: timestamp("settled_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => ({
  /** One obligation per source event. */
  uniqueSource: uniqueIndex("card_obligations_source_idx").on(t.source, t.sourceRef),
  /** The restriction check and the recovery sweep. */
  byUserStatus: index("card_obligations_user_status_idx").on(t.userId, t.status),
}));
export type CardObligation = typeof cardObligations.$inferSelect;

/** Every recovery instalment against an obligation, so each wallet debit has its own audit line. */
export const cardObligationRecoveries = pgTable("card_obligation_recoveries", {
  id: serial("id").primaryKey(),
  obligationId: integer("obligation_id").notNull(),
  userId: varchar("user_id").notNull(),
  /**
   * Which balance this instalment came from. `NGN_WALLET` is the only value. There is no USD
   * source, because a card balance is the provider's figure, not a PulsePay fund. See `cards/obligations.ts`.
   */
  source: text("source").notNull(),
  /** Naira taken in this instalment. */
  amountNgn: numeric("amount_ngn", { precision: 14, scale: 2 }).notNull(),
  /** The wallet ledger row this recovery wrote. */
  transactionId: integer("transaction_id"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({
  byObligation: index("card_obligation_recoveries_obligation_idx").on(t.obligationId),
}));
export type CardObligationRecovery = typeof cardObligationRecoveries.$inferSelect;

// Pulse Vault (savings pots).
export const vaultSavings = pgTable("vault_savings", {
  id: serial("id").primaryKey(),
  userId: varchar("user_id").notNull().references(() => users.id),
  walletId: integer("wallet_id").notNull().references(() => wallets.id),
  name: text("name").notNull(),
  targetAmount: numeric("target_amount", { precision: 10, scale: 2 }).notNull(),
  savedAmount: numeric("saved_amount", { precision: 10, scale: 2 }).default("0.00").notNull(),
  // A Vault pays no interest. This column is inert and defaults to zero; it is kept only so old
  // rows are not orphaned.
  interestRate: numeric("interest_rate", { precision: 5, scale: 2 }).default("0.00").notNull(),
  lockUntil: timestamp("lock_until"),
  isLocked: boolean("is_locked").default(false).notNull(),
  isBroken: boolean("is_broken").default(false).notNull(),    // withdrawn early
  isCompleted: boolean("is_completed").default(false).notNull(),
  createdAt: timestamp("created_at").defaultNow(),
});

/**
 * A vault withdrawal in flight: money that has left the vault and not yet reached the wallet.
 * Until `available_at` the payout is `pending` and the customer or support can cancel it, which
 * restores the principal. See api-server/src/vault/payoutPolicy.ts.
 * `gross_amount` is the only record of the principal (the claim zeroes `saved_amount`), and the
 * penalty and net are frozen so the quoted figure is the one that settles.
 */
export const vaultPayouts = pgTable("vault_payouts", {
  id: serial("id").primaryKey(),
  vaultId: integer("vault_id").notNull().references(() => vaultSavings.id),
  userId: varchar("user_id").notNull().references(() => users.id),
  walletId: integer("wallet_id").notNull().references(() => wallets.id),
  /** Vault name at request time, so an email or statement reads correctly later. */
  vaultName: text("vault_name"),
  /** The principal taken out of the vault, and the only record of it. */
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
  /** 'customer' or 'admin:<id>': who cancelled it. Needed for disputes. */
  cancelledBy: text("cancelled_by"),
  /** Why settlement gave up, on the rows an operator has to look at. */
  failureReason: text("failure_reason"),
  /** The gross-credit ledger row, written at settlement. */
  transactionId: integer("transaction_id"),
}, (t) => ({
  /** The settlement queue. Partial in the migration; drizzle cannot express that. */
  dueQueue: index("vault_payouts_due_idx").on(t.status, t.availableAt),
  /** The customer's "arriving soon" list. */
  byUser: index("vault_payouts_user_idx").on(t.userId, t.requestedAt),
}));
export type VaultPayout = typeof vaultPayouts.$inferSelect;

// Recurring wallet-to-vault funding on a customer-set cadence. A budgeting tool; it pays nothing.
// Schedules hold the customer's editable intent; occurrences record what happened and never change.
// `UNIQUE (schedule_id, occurrence_key)` makes each occurrence run once, and the engine inserts the
// occurrence in the same transaction as the debit.
export const vaultAutoFundSchedules = pgTable("vault_auto_fund_schedules", {
  id: serial("id").primaryKey(),
  vaultId: integer("vault_id").notNull().references(() => vaultSavings.id),
  userId: varchar("user_id").notNull().references(() => users.id),
  /** The wallet debited. Frozen at creation so a later default-wallet change cannot redirect it. */
  walletId: integer("wallet_id").notNull().references(() => wallets.id),
  /**
   * The fixed amount, in kobo. Integer, unlike the older naira `numeric(_, 2)` vault columns, so a
   * repeating amount cannot accumulate rounding drift. Convert with `toKobo` / `koboToNumber` in `money.ts`.
   */
  amountKobo: integer("amount_kobo").notNull(),
  /** daily | weekly | monthly. Text, per the no-pgEnum convention. */
  frequency: text("frequency").notNull(),
  /**
   * Which day the cadence lands on; NULL for daily. Weekly: ISO day-of-week, 1 = Monday to 7 = Sunday.
   * Monthly: 1 to 28 only, so every month has the day. Also enforced by a DB check.
   */
  executionDay: integer("execution_day"),
  /**
   * Time of day in Africa/Lagos, stored as wall-clock hour and minute. `nextRunAt` is the resolved
   * UTC instant. See `autoFundPolicy.ts` for why a fixed +01:00 is correct for Lagos.
   */
  executionHour: integer("execution_hour").notNull(),
  executionMinute: integer("execution_minute").default(0).notNull(),
  /** No occurrence is generated before this instant. */
  startDate: timestamp("start_date").notNull(),
  /** Optional. Inclusive of the day, exclusive of anything after it. NULL = runs until stopped. */
  endDate: timestamp("end_date"),
  /**
   * active | paused | cancelled. `cancelled` is terminal (forced when the vault is cancelled);
   * `paused` is reversible. The worker re-reads this inside the money transaction.
   */
  status: text("status").default("active").notNull(),
  /**
   * The resolved UTC instant of the next occurrence, and the claim column. Advanced in the same
   * transaction that records the occurrence, so a crash cannot skip or repeat a date.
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
  /** Whether a vault has a schedule; read on the vault screen and on cancellation. */
  byVault: index("vault_autofund_vault_idx").on(t.vaultId),
  byUser: index("vault_autofund_user_idx").on(t.userId),
  /**
   * One active-or-paused schedule per vault is enforced in the migration as a partial unique
   * index, which drizzle cannot express. Cancelled rows remain as history.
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
  /** Days 1 to 28 for monthly, 1 to 7 for weekly, NULL for daily. See `executionDay`. */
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
 * One attempt at one scheduled date. Immutable once written. Outcomes that moved nothing, such
 * as `insufficient_funds`, are recorded too; they are shown to the customer and not retried.
 */
export const vaultAutoFundOccurrences = pgTable("vault_auto_fund_occurrences", {
  id: serial("id").primaryKey(),
  scheduleId: integer("schedule_id").notNull().references(() => vaultAutoFundSchedules.id),
  /** Denormalised, so an occurrence still reads correctly after a schedule is edited. */
  vaultId: integer("vault_id").notNull(),
  userId: varchar("user_id").notNull().references(() => users.id),
  walletId: integer("wallet_id").notNull(),
  /**
   * The deterministic identity of this occurrence: `YYYYMMDDTHHmm` of `scheduledFor` in UTC.
   * Recomputable by a retry; unique with `schedule_id`, which is the once-only guarantee.
   */
  occurrenceKey: text("occurrence_key").notNull(),
  /** The instant this occurrence was for, not when it ran. They differ after an outage. */
  scheduledFor: timestamp("scheduled_for").notNull(),
  /** The amount attempted, frozen here so a later edit to the schedule cannot rewrite history. */
  amountKobo: integer("amount_kobo").notNull(),
  /** funded | insufficient_funds | skipped */
  status: text("status").notNull(),
  /** For `skipped`: vault_cancelled | vault_completed | schedule_inactive | past_end_date. */
  skipReason: text("skip_reason"),
  /** The wallet-debit ledger row. NULL unless funded. */
  transactionId: integer("transaction_id"),
  /**
   * The deterministic ledger reference, `VAULT-AF-<scheduleId>-<occurrenceKey>`. Also written to
   * `transactions.gateway_transaction_reference`, where a partial unique index stops a second ledger row.
   */
  reference: text("reference").notNull(),
  /** The wallet balance when funds were insufficient; the evidence behind the notice. */
  walletBalanceKobo: integer("wallet_balance_kobo"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({
  /**
   * The once-only constraint. Named because the engine catches its violation to detect that
   * another worker already ran this occurrence.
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
 * Each row is a complete version valid from `effective_from` to `effective_to`, not a diff;
 * `effective_to IS NULL` marks the current one (at most one per schedule, by partial unique index).
 * The schedule row stays the live configuration the worker reads; versions are written in the
 * same transaction as the schedule change.
 */
export const vaultAutoFundConfigVersions = pgTable("vault_auto_fund_config_versions", {
  id: serial("id").primaryKey(),
  scheduleId: integer("schedule_id").notNull().references(() => vaultAutoFundSchedules.id),
  /** Denormalised so a version still reads correctly if the vault is later closed. */
  vaultId: integer("vault_id").notNull(),
  userId: varchar("user_id").notNull().references(() => users.id),
  walletId: integer("wallet_id").notNull(),

  /* The configuration as it stood, in full. */
  amountKobo: integer("amount_kobo").notNull(),
  frequency: text("frequency").notNull(),
  executionDay: integer("execution_day"),
  executionHour: integer("execution_hour").notNull(),
  executionMinute: integer("execution_minute").notNull().default(0),
  startDate: timestamp("start_date").notNull(),
  endDate: timestamp("end_date"),
  /** active | paused | cancelled, as at this version. */
  status: text("status").notNull(),

  /* When this version was in force. */
  effectiveFrom: timestamp("effective_from").notNull().defaultNow(),
  /** NULL means in force. Set at the instant the next version takes over. */
  effectiveTo: timestamp("effective_to"),

  /* Why it changed, and who changed it. */
  /**
   * created | amount_changed | cadence_changed | schedule_changed | end_date_changed
   * | paused | resumed | cancelled. Recorded rather than derived, since pause and resume
   * leave no field difference.
   */
  changeReason: text("change_reason").notNull(),
  /**
   * `customer`, `customer:fin`, `admin:<id>` or `system:<what>`. `customer:fin` marks a
   * configuration confirmed inside Fin rather than on the Vault screen.
   */
  changedBy: text("changed_by").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({
  /** Version history for a schedule, newest first. */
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

export const platformRevenue = pgTable("platform_revenue", {
  id: serial("id").primaryKey(),
  type: text("type").notNull(), // transfer_margin | fx_spread | vtu_margin | vault_break_penalty
  // Gross fee charged to the user (revenue before provider cost).
  amount: numeric("amount", { precision: 10, scale: 2 }).notNull(),
  // What the provider (e.g. 9PSB) charges us for this operation. Null for older rows and for
  // revenue types with no provider cost.
  wholesaleCost: numeric("wholesale_cost", { precision: 10, scale: 2 }),
  // amount − wholesaleCost, stored so historical margin survives rate-card changes. May be
  // negative when a zero-fee transfer still incurs a provider cost; keep the loss visible.
  netMargin: numeric("net_margin", { precision: 10, scale: 2 }),
  referenceId: text("reference_id"),
  description: text("description"),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => ({
  /** Revenue reporting, and the per-day loop in the admin analytics view. */
  typeAge: index("platform_revenue_type_created_idx").on(t.type, t.createdAt),
}));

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

export const passwordResetTokens = pgTable("password_reset_tokens", {
  id: serial("id").primaryKey(),
  userId: varchar("user_id").notNull().references(() => users.id),
  token: varchar("token", { length: 128 }).notNull().unique(),
  expiresAt: timestamp("expires_at").notNull(),
  used: boolean("used").default(false).notNull(),
  createdAt: timestamp("created_at").defaultNow(),
});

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

// Bank controls: dynamic kill-switches and config.
export const bankControls = pgTable("bank_controls", {
  id: serial("id").primaryKey(),
  key: text("key").notNull().unique(),
  value: text("value").notNull(),
  description: text("description"),
  updatedAt: timestamp("updated_at").defaultNow(),
  updatedBy: text("updated_by"),
});

// Marketing banners shown in the user app.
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
   * How the banner's tap is resolved: `none` | `screen` | `url`. Defaults to `url` because older
   * banners were all free-text `cta_url` links; a banner with no `cta_url` renders no button anyway.
   */
  ctaType: text("cta_type").default("url").notNull(),
  /**
   * A stable destination id from `api-server/src/bannerDestinations.ts` when `cta_type = 'screen'`.
   * An id rather than a route, so banners survive screen reorganisation. The mobile registry maps
   * id to route, and a parity test keeps both sides in sync.
   */
  ctaDestination: text("cta_destination"),
  /**
   * Which surface this banner appears on: `home` | `support`. Lets operators post Support Centre
   * notices without an app release. Defaults to `home` so older banners stay on the dashboard.
   */
  placement: text("placement").default("home").notNull(),
  isActive: boolean("is_active").default(false).notNull(),
  createdAt: timestamp("created_at").defaultNow(),
  createdBy: text("created_by"),
});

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
   * The merchant as the provider stated it. `merchantName` is stored verbatim as the evidentiary
   * record; the cleaned display name lives on `card_merchants`, keyed by `merchantKey`.
   * All nullable; readers treat null as unknown and fall back to `description`.
   */
  merchantName: text("merchant_name"),
  /**
   * Normalised join key into `card_merchants`, derived from the descriptor. Not a foreign key, so a
   * transaction can be inserted before its merchant row exists.
   */
  merchantKey: text("merchant_key"),
  /** Merchant Category Code, e.g. "5815" for digital goods. Useful for grouping. */
  merchantMcc: text("merchant_mcc"),
  /** The acquirer's merchant id; stable behind a changing descriptor. */
  merchantMid: text("merchant_mid"),
  merchantCity: text("merchant_city"),
  merchantCountry: text("merchant_country"),

  /*
   * Recurrence. `providerCategory` is Swerv's `data.category` verbatim (e.g. "subscription").
   * `isRecurring` is the derived verdict and `recurringReason` records which signal produced it
   * (see cards/recurringCharge.ts), so support can explain it later.
   * `CARD_REFUND` is a PulsePay value written by `cards/cardRefund.ts`; its `providerEventType` is
   * `'FUNDING'`, and `cards/transactionActivity.ts` reads this column so a refund is not shown as a top-up.
   */
  providerCategory: text("provider_category"),
  isRecurring: boolean("is_recurring").default(false).notNull(),
  recurringReason: text("recurring_reason"),

  /*
   * FX snapshot: the rate this conversion actually used, so past conversions are not re-priced when
   * the rate changes. Null on older rows means unknown, never zero; the reversal route falls back to
   * the current wholesale rate only then. `amount` is the USD credited; `sourceAmountNgn` is what the
   * customer paid.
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
   * Exactly-once claim for the successful card-balance mutation, set in the same transaction as the
   * balance update. PENDING/UNKNOWN never consume it.
   */
  fundingBalanceAppliedAt: timestamp("funding_balance_applied_at"),
  /**
   * Exactly-once claim for removing a previously applied funding after an issuer reversal.
   * Set in the same transaction as either the authoritative snapshot or relative subtraction.
   */
  fundingBalanceReversedAt: timestamp("funding_balance_reversed_at"),
  createdAt: timestamp("created_at").defaultNow(),
  /**
   * The atomic claim for the admin reversal route. Set once, in the same transaction as the wallet
   * credit, by an UPDATE guarded on NULL, so concurrent reversals cannot both succeed. See migrate_card_fx.ts.
   */
  reversedAt: timestamp("reversed_at"),
  /** Admin user id who performed the reversal, for the audit trail. */
  reversedBy: text("reversed_by"),
}, (table) => [
  /*
   * Provider transaction id is the only issuer-confirmed funding identity. The provider_ref arm
   * covers only old synchronous-route rows whose source/FX evidence proves provider_ref is
   * transaction.id. Deployment builds this index CONCURRENTLY; startup only verifies it exists.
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

// PCI DSS: disputes are looked up by txId / userId / RRN, never by raw card number.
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

// Admin-controlled card FX and fees.
export const cardSettings = pgTable("card_settings", {
  id: serial("id").primaryKey(),
  key: text("key").notNull().unique(),
  value: text("value").notNull(),
  description: text("description"),
  updatedAt: timestamp("updated_at").defaultNow(),
  updatedBy: text("updated_by"),
});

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

export const insertBankControlSchema = createInsertSchema(bankControls).omit({ id: true, updatedAt: true });
export const insertAppBannerSchema = createInsertSchema(appBanners).omit({ id: true, createdAt: true });
export const insertAuditTrailSchema = createInsertSchema(adminAuditTrails).omit({ id: true, createdAt: true });

// Webhook handlers store the raw payload here, return 200 OK, and a background worker
// processes each item asynchronously with retries.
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

// Nightly (23:59) comparison of gateway webhook_logs against wallet transactions, to surface
// ledger discrepancies.
export const reconciliationReports = pgTable("reconciliation_reports", {
  id: serial("id").primaryKey(),
  runDate: timestamp("run_date").defaultNow().notNull(),
  /**
   * The business day this report covers, as a calendar date in Africa/Lagos. A `date` so it cannot
   * be misread across timezones; uniqueness is enforced on it. Nullable because error rows have no
   * period. Rows from before the timezone cutover carry the UTC day they actually covered.
   */
  reportingDay: date("reporting_day"),
  /**
   * Set when another report replaces this one for the same business day; NULL means current.
   * Lets one-report-per-day be a constraint without deleting compliance history.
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
   * One live report per business day. Partial so error rows with no period and superseded reports
   * can stay in the table.
   */
  uniqueReportingDay: uniqueIndex("reconciliation_reports_reporting_day_key")
    .on(t.reportingDay)
    .where(sql`reporting_day IS NOT NULL AND superseded_at IS NULL`),
}));
export type ReconciliationReport = typeof reconciliationReports.$inferSelect;

// Every successfully processed inbound webhook event. UNIQUE (provider, event_ref) is the
// DB-level mutex that stops a replayed webhook double-crediting a wallet.
export const webhookLogs = pgTable("webhook_logs", {
  id: serial("id").primaryKey(),
  provider: text("provider").notNull(),    // "psb" | "flutterwave" | "swerv"
  eventRef: text("event_ref").notNull(),   // Provider's unique transaction/event ID
  eventType: text("event_type"),           // e.g. "SUCCESSFUL_TRANSACTION"
  /**
   * Two kinds of row with different status vocabularies.
   * Receipt rows (`event_ref` prefixed `receipt_`), written before authentication: `received` then one of
   * `rejected_bad_auth`, `rejected_no_secret`, `auth_ok`, `unrecognised_money`, `money_without_reference`,
   * `ignored`, `ignored_no_event`, `mutex_error`, `queue_unavailable`. `auth_ok` is terminal here.
   * Mutex rows (provider's own reference), the exactly-once lock: `pending` then `processed` | `skipped`
   * (terminal, ref stays locked) | `failed` (ref renamed `released:<ts>:<ref>` so a retry can get through).
   * Card webhooks keep their outcome in `card_webhook_events`, so a card webhook never reaches `processed`
   * here; `auth_ok` is its final state.
   */
  status: text("status").notNull().default("processed"),
  processedAt: timestamp("processed_at").defaultNow().notNull(),
}, (t) => ({
  uniqueProviderRef: uniqueIndex("webhook_logs_provider_event_ref_idx").on(t.provider, t.eventRef),
}));
export type WebhookLog = typeof webhookLogs.$inferSelect;

// The counterparty of a ledger row, recorded when the money moved (today, inbound bank-rail credits),
// so history and statements can say "Transfer from Ada Obi · PulsePay". The `transactions` row is unchanged.
// `peer_kind = 'pulsepay'` only when proven: the sender account is a PulsePay wallet at the partner bank,
// or the credit pairs with a customer's outgoing `bank_transfers` row. Otherwise it is a bank sender.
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
  /** Last four digits only. */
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

// Suspense account for real inbound money that cannot be attributed to exactly one customer:
// `resolveAccountOwner` returns null when a NUBAN maps to zero or several active accounts.
// Each row is a queryable, alertable record of a held credit. It is not a ledger or a balance;
// resolution is a human decision, and the money then moves through the normal credit path.
export const inboundCreditQuarantine = pgTable("inbound_credit_quarantine", {
  id: serial("id").primaryKey(),
  provider: text("provider").notNull(),
  /** The provider's stable reference for the credit. The key to reconcile against. */
  providerRef: text("provider_ref").notNull(),
  eventKind: text("event_kind"),
  /**
   * The provider-confirmed amount, never the webhook-stated one, which an attacker can name.
   */
  amount: numeric("amount", { precision: 14, scale: 2 }).notNull(),
  /** The destination NUBAN the sender paid into, which could not be resolved. */
  accountNumber: text("account_number"),
  /**
   * Why it could not be banked, which drives the operator's next step.
   * "no_active_account": no active current-provider row. "ambiguous_account": several active rows.
   * "no_beneficiary": card credit with no provider-verified beneficiary. "pnd_restricted": owner under
   * Post No Debit. "wallet_not_found": owner has no wallet; provision one and release. "cap_exceeded":
   * would breach the owner's KYC balance cap; upgrade the tier or return the money.
   */
  reason: text("reason").notNull(),
  /**
   * Sender details: third-party PII, kept only here and only while the credit is outstanding,
   * to trace who a stranded payment belongs to.
   */
  senderName: text("sender_name"),
  senderAccountNumber: text("sender_account_number"),
  senderBank: text("sender_bank"),
  /** open, then resolved (credited to a customer) | returned (sent back) | rejected (not ours). */
  status: text("status").notNull().default("open"),
  /**
   * How many times the provider has redelivered this credit. A failed event releases its mutex ref
   * so retries still work, so redeliveries are counted on one row.
   */
  attempts: integer("attempts").notNull().default(1),
  lastSeenAt: timestamp("last_seen_at").defaultNow().notNull(),
  /** Set when an operator closes the row. Free text: what was done and why. */
  resolutionNote: text("resolution_note"),
  /**
   * The admin who closed it and the customer it was credited to. Not foreign keys, so this
   * reconciliation evidence survives either account being erased.
   */
  resolvedBy: varchar("resolved_by"),
  creditedUserId: varchar("credited_user_id"),
  resolvedAt: timestamp("resolved_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({
  /**
   * One row per stuck credit, permanently. Not partial on `status`, so a redelivery after
   * resolution increments `attempts` on the closed row instead of inviting a second credit.
   */
  uniqueProviderRef: uniqueIndex("inbound_credit_quarantine_provider_ref_idx")
    .on(t.provider, t.providerRef),
}));
export type InboundCreditQuarantine = typeof inboundCreditQuarantine.$inferSelect;

/** An unattributable credit still waiting on a human. */
export const QUARANTINE_STATUS_OPEN = "open" as const;

/**
 * Every reason confirmed money may be held instead of banked. `reason` has no CHECK constraint,
 * so this union keeps the values consistent. Widen it here, never at a call site.
 */
export type QuarantineReason =
  | "no_active_account"
  | "ambiguous_account"
  | "no_beneficiary"
  | "pnd_restricted"
  | "wallet_not_found"
  | "cap_exceeded";

// Idempotency for customer-initiated outbound money movement (webhook_logs covers inbound).
// Only the client can say a request is a retry, so the key is client-supplied; the UNIQUE
// index is the mutex, and the stored response lets a retry get the original outcome.
export const idempotencyKeys = pgTable("idempotency_keys", {
  id: serial("id").primaryKey(),
  userId: text("user_id").notNull(),
  // Route-level namespace, e.g. "transfer.external", so one key reused across operations
  // does not collide.
  scope: text("scope").notNull(),
  // Client-supplied Idempotency-Key, or a server-derived "auto:<hash>" when none was sent.
  requestKey: text("request_key").notNull(),
  // Hash of the semantic request fields. Reusing one key for a different payment is an
  // error, not a replay.
  fingerprint: text("fingerprint").notNull(),
  // in_progress: claimed, handler still running; a concurrent retry must wait.
  // completed: handler finished; response_status/body replay verbatim.
  // indeterminate: the provider call may have moved money (timeout). The key is not released,
  // because re-running could pay twice; reconcile instead.
  state: text("state").notNull().default("in_progress"),
  responseStatus: integer("response_status"),
  responseBody: text("response_body"),
  /**
   * The money this key is bound to, set by `bindMoneyInFlight` once the customer is debited or a
   * provider request is accepted. After that the key must not be released on a dropped connection.
   * `reconcileBoundIdempotencyKeys` promotes stale bound `in_progress` rows to `indeterminate` and
   * releases a key once the named transaction is terminal.
   * Free text for people, e.g. `bill.airtime:tx=8123 ref=9PA000000000008123`.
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

export const adminInvites = pgTable("admin_invites", {
  id: serial("id").primaryKey(),
  email: text("email").notNull(),
  role: text("role").notNull().default("admin"),
  /**
   * Staffing details set by the super-admin who sends the invite, not by the invitee. This is the
   * name the audit trail resolves to; the department groups compliance exports. Nullable in the
   * column, but the create route requires both.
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

// Security events (telemetry and audit).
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
   * When an administrator marked this event as dealt with, and who. `acknowledgedNote` is
   * optional free text, e.g. "known, chasing 9PSB".
   */
  acknowledgedAt: timestamp("acknowledged_at"),
  acknowledgedBy: varchar("acknowledged_by"),
  acknowledgedNote: text("acknowledged_note"),
}, (t) => ({
  /**
   * `logSecurityEvent` writes here from the authentication paths. The admin security view orders by
   * recency and optionally filters by severity or type, so all three shapes are indexed.
   */
  recent: index("security_events_created_idx").on(t.createdAt.desc()),
  bySeverity: index("security_events_severity_created_idx").on(t.severity, t.createdAt.desc()),
  byType: index("security_events_type_created_idx").on(t.type, t.createdAt.desc()),
}));
export type SecurityEvent = typeof securityEvents.$inferSelect;

// Active sessions (user device tracker).
export const activeSessions = pgTable("active_sessions", {
  id: serial("id").primaryKey(),
  userId: varchar("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  sessionToken: text("session_token").notNull().unique(),
  deviceInfo: text("device_info"),
  /**
   * The hardware model the handset reported, sanitised, e.g. "Pixel 8 Pro". Kept separate from the
   * server-derived `device_info` so a spoofed model cannot misrepresent the session kind.
   * Written once at login. Null for browsers and builds that do not send it. See api-server/src/deviceModel.ts.
   */
  deviceModel: text("device_model"),
  ipAddress: text("ip_address"),
  lastActive: timestamp("last_active").defaultNow(),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => ({
  /** "My devices", and the revoke-all-others path. */
  byUser: index("active_sessions_user_idx").on(t.userId),
}));
export type ActiveSession = typeof activeSessions.$inferSelect;

// Refresh tokens (mobile bearer authentication).
/**
 * Rotating 30-day refresh tokens for the native app (access tokens last 15 minutes), grouped into
 * families per sign-in. Spent tokens are kept, so presenting a rotated token again revokes the
 * whole family. Only SHA-256 digests are stored. `session_id` lets revocation destroy the backing
 * session; `last_used_at` seeds the step-up idle clock when a refresh rebuilds an evicted session
 * (see `requireRecentActivity` in security.ts and refreshTokenStore.ts).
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

export const notifications = pgTable("notifications", {
  id: serial("id").primaryKey(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  body: text("body").notNull(),
  type: text("type").notNull().default("info"),
  isRead: boolean("is_read").notNull().default(false),

  // Rich broadcast fields (see notifications/broadcast.ts).
  /**
   * MONEY | SECURITY | ACCOUNT | NEWS, the feed's filter tabs. Null means derive it from `type` via
   * `CATEGORY_BY_TYPE` in the mobile app; a value lets a broadcast choose its own tab.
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
   * Where the CTA goes: an in-app path for INTERNAL_ROUTE, an https URL for EXTERNAL_URL.
   * Resolved against the mobile `NOTIFICATION_ROUTES` allowlist, never passed to `router.push`
   * directly, to prevent navigation injection.
   */
  actionTarget: text("action_target"),
  /** Button label, e.g. "Get Your Card". Null → no button even if a target is set. */
  actionLabel: varchar("action_label", { length: 48 }),
  /**
   * Groups the per-user rows of one broadcast. Rows are per user because `is_read` is per person.
   * Null for an ordinary transactional notification.
   */
  broadcastId: varchar("broadcast_id", { length: 64 }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({
  /**
   * A customer's notification list in read order. The `.references()` FK does not create an index
   * in PostgreSQL, and the unread count is fetched on every app open.
   */
  byUser: index("notifications_user_created_idx").on(t.userId, t.createdAt.desc()),
  /** A broadcast's rows, for the admin history and for deleting one broadcast. */
  byBroadcast: index("notifications_broadcast_idx").on(t.broadcastId),
}));
export type Notification = typeof notifications.$inferSelect;
export const insertNotificationSchema = createInsertSchema(notifications).omit({ id: true, createdAt: true });
export type InsertNotification = typeof notifications.$inferInsert;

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

/*
 * Support tickets: the single support case record, replacing `support_messages`, chat rooms,
 * `guest_support_messages` and `disputes` as inboxes. AI and human agents act on the ticket; chat
 * rooms remain only as the live transport. See migrate_support_tickets.ts for the data migration.
 */

export const supportTickets = pgTable(
  "support_tickets",
  {
    id: serial("id").primaryKey(),
    /** Customer-quotable reference, e.g. PP-102394. Unique, never reused. */
    reference: text("reference").notNull().unique(),
    /**
     * Null for a public/landing-page complaint, where the submitter has no account yet.
     * Staff can associate one later.
     */
    userId: varchar("user_id").references(() => users.id),
    /** Where the ticket came from: app | transaction | public. */
    source: text("source").notNull().default("app"),
    category: text("category").notNull(),
    issueType: text("issue_type").notNull(),
    subject: text("subject").notNull(),
    description: text("description").notNull(),
    /**
     * SUBMITTED | RECEIVED | UNDER_REVIEW | ACTION_REQUIRED | ESCALATED | RESOLVED | CLOSED.
     * The customer-facing label is derived, never stored.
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

    // Contact details for a public complaint.
    contactName: text("contact_name"),
    contactEmail: text("contact_email"),
    contactPhone: text("contact_phone"),

    // Attached transaction context, denormalised so the case still shows what was reported
    // if the transaction is later amended or archived.
    transactionId: integer("transaction_id"),
    transactionReference: text("transaction_reference"),
    transactionType: text("transaction_type"),
    transactionAmount: numeric("transaction_amount", { precision: 12, scale: 2 }),
    transactionStatus: text("transaction_status"),
    transactionDate: timestamp("transaction_date"),
    transactionCounterparty: text("transaction_counterparty"),
    transactionProviderRef: text("transaction_provider_ref"),

    resolution: text("resolution"),
    resolvedAt: timestamp("resolved_at"),
    closedAt: timestamp("closed_at"),
    escalatedAt: timestamp("escalated_at"),
    /** Bounded to stop a resolved case being reopened indefinitely. */
    reopenCount: integer("reopen_count").notNull().default(0),
    /** Set when the customer confirms the resolution was correct. */
    resolutionConfirmedAt: timestamp("resolution_confirmed_at"),
    /*
     * Whether the resolution helped (yes/no). NULL means not asked or not answered, and must stay
     * distinct from both answers. See `migrate_support_csat.ts`.
     */
    satisfactionResolved: boolean("satisfaction_resolved"),
    satisfactionAt: timestamp("satisfaction_at"),
    /** Offered only on a "No" answer. */
    satisfactionComment: text("satisfaction_comment"),
    lastCustomerReplyAt: timestamp("last_customer_reply_at"),
    lastAgentReplyAt: timestamp("last_agent_reply_at"),
    /** True once PulseAssist has answered on this ticket. */
    aiAssisted: boolean("ai_assisted").notNull().default(false),
    /*
     * Service levels. Deadlines are computed at creation and stored, so the overdue queue is a
     * WHERE clause and a case is judged against the promise it was opened under.
     */
    firstResponseDueAt: timestamp("first_response_due_at"),
    resolutionDueAt: timestamp("resolution_due_at"),
    /**
     * When a human agent first replied. AI replies do not set this, so the SLA reflects a person
     * having looked at the case.
     */
    firstRespondedAt: timestamp("first_responded_at"),
    /** Set once a deadline passes unmet, so breaches stay countable afterwards. */
    slaBreachedAt: timestamp("sla_breached_at"),
    /*
     * Structured outcome. `resolution` is the free text the customer reads; the code makes
     * outcomes countable. See support/resolution.ts.
     */
    resolutionCode: text("resolution_code"),
    /**
     * Whether money went back to the customer. A flag so it can be reconciled against actual credits.
     */
    refundIssued: boolean("refund_issued").notNull().default(false),
    refundAmount: numeric("refund_amount", { precision: 12, scale: 2 }),
    /** Links a case to the card chargeback raised from it. */
    chargebackId: integer("chargeback_id"),
    /**
     * The case this one continues. CLOSED is terminal; a closed case is reopened by creating a
     * linked ticket.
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
     * Staff-only notes, filtered out of every customer-facing read. Same table so the agent sees
     * one chronological thread.
     */
    isInternalNote: boolean("is_internal_note").notNull().default(false),

    /**
     * How the message reached us: "app" or "email". The email columns are provider-neutral, so
     * switching EMAIL_PROVIDER needs no migration and old rows keep the provider that carried them.
     */
    channel: text("channel").notNull().default("app"),

    /**
     * The provider's id for the email: RFC-5322 Message-ID for inbound, the send-time id for outbound.
     * Inbound In-Reply-To/References headers are matched against it to thread replies.
     */
    providerMessageId: text("provider_message_id"),

    /** Which provider carried it. Diagnostic only; no business logic may branch on it. */
    emailProvider: text("email_provider"),

    /**
     * The provider's id for the inbound webhook event, inbound rows only. Its unique index stops a
     * replayed webhook inserting a second copy (23505); NULLs for app messages are unaffected.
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
 * Inbound email attachment metadata only. Bytes are not stored, because container disks are
 * ephemeral and no object store is configured, and provider signed URLs are not durable either.
 * Content is fetched on demand through the provider adapter using `providerAttachmentId`.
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
    /** "inline" | "attachment". Inline images are part of the body, not a document. */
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
 * Push notifications (Expo). Replaces the Web Push `push_subscriptions` table, dropped by
 * migrate_push_devices.ts. Sending is asynchronous in two stages, each surviving a restart:
 * push_devices (who we can reach), push_outbox (what to send, and whether it was sent),
 * push_receipts (tickets awaiting an outcome).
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
    /** The client's install id. Diagnostics only; the token identifies the install. */
    deviceId: text("device_id"),
    /**
     * Set when Expo reports the token dead, instead of deleting the row, so "was this customer
     * notified?" stays answerable. Re-registering the token clears it.
     */
    disabledAt: timestamp("disabled_at"),
    disabledReason: varchar("disabled_reason", { length: 48 }),
    lastSeenAt: timestamp("last_seen_at").defaultNow().notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    /*
     * Unique on the token alone, not (user_id, token). An Expo token identifies one install, and a
     * new user signing in on the same handset gets the same token, so registration must reassign it
     * or the new user receives the previous user's alerts.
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
     * Identifies the logical event, not the row. Unique, so a replayed webhook or re-invoked
     * handler cannot enqueue the same notification twice.
     */
    dedupeKey: text("dedupe_key").notNull(),
    userId: varchar("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    body: text("body").notNull(),
    /** Client-side routing hints, e.g. `{ url: "/cards" }`. */
    data: jsonb("data").notNull().default({}),
    /**
     * Optional banner image for a rich (big-picture) push, sent as Expo's `richContent.image`.
     * Null for transactional pushes, which are text-only.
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
 * Queued outbound email, Postgres-backed like `push_outbox` (there is no Redis in this stack), so a
 * provider 429 or outage no longer loses a notification. Support ticket correspondence is sent
 * directly instead, because it needs the provider's message id at once to thread replies.
 */
export const emailOutbox = pgTable(
  "email_outbox",
  {
    id: serial("id").primaryKey(),
    /**
     * Identifies the logical event, not the row. Unique, so a replayed webhook, retried handler or
     * double-tapped request cannot mail the same customer twice.
     */
    dedupeKey: text("dedupe_key").notNull(),
    /**
     * Nullable because operational mail (float alerts, reconciliation breaks, SLA escalations) goes
     * to mailboxes that are not users.
     */
    userId: varchar("user_id").references(() => users.id, { onDelete: "cascade" }),
    toAddress: text("to_address").notNull(),
    subject: text("subject").notNull(),
    html: text("html").notNull(),
    /** Plain-text alternative, when the caller rendered one. */
    textBody: text("text_body"),
    /**
     * Sender identity, or null to resolve at send time (the normal case), so fixing a bad From
     * also fixes rows already queued.
     */
    fromAddress: text("from_address"),
    replyTo: text("reply_to"),
    /**
     * Event kind, e.g. `kyc_approved`, `card_frozen`, `debit_alert`. Not used for routing; it makes
     * per-category delivery queryable in admin diagnostics.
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
     * The `email_sends` row this delivers, for a campaign; NULL for transactional mail. When set,
     * the worker re-checks consent and suppression, attaches the unsubscribe token and counts the
     * outcome. Campaigns share this queue so there is one scheduler and one suppression check.
     * Deleting a campaign leaves the row as an ordinary send that the re-check refuses and records.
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

/**
 * One admin-composed email announcement and what it did. Outbox rows are per recipient and pruned
 * after 30 days (`pruneSentEmailOutbox`), so this row is the lasting campaign record. `bodyText` is
 * the admin's plain text, not HTML, so re-rendering cannot change the archive.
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
     * The plain-English rendering of the filter from `describeAudience`, stored as the operator saw
     * it at send time.
     */
    audienceDescription: text("audience_description").notNull(),
    /** draft | queued | sent | failed */
    status: varchar("status", { length: 16 }).default("queued").notNull(),
    /**
     * Recipients the audience resolved to, and how many were enqueued. They differ when a customer
     * has opted out or has no usable address.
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

/**
 * A customer's decision about one optional email category. A row is a decision; no row means the
 * default (subscribed). So registration inserts nothing, a new category is live for everyone at
 * once, and `updated_at` dates the customer's choice. Audiences must use an anti-join:
 * `NOT EXISTS (SELECT 1 FROM email_preferences WHERE user_id = u.id AND category = $1 AND subscribed = false)`.
 * The CHECK admits only the optional categories, so required mail (e.g. password reset) cannot be
 * opted out of. The list mirrors `email/categories.ts`, and a test asserts they agree.
 */
export const emailPreferences = pgTable(
  "email_preferences",
  {
    id: serial("id").primaryKey(),
    /**
     * FK to users. The API maps the violation for an unknown customer to `unknown_user` rather than a 500.
     */
    userId: varchar("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** One of the OPTIONAL categories. Required categories are rejected by the CHECK below. */
    category: varchar("category", { length: 32 }).notNull(),
    /**
     * `false` is an opt-out; `true` is an explicit opt-back-in, dated by `updated_at`.
     */
    subscribed: boolean("subscribed").notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    /**
     * The ON CONFLICT target for the upsert. Unique, so simultaneous unsubscribes resolve to one row.
     */
    uniqueIndex("idx_email_preferences_user_category").on(table.userId, table.category),
    /**
     * Partial, on opt-outs only, which are the only rows the anti-join needs.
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

/**
 * An address PulsePay must not send to, whatever the customer's preferences say. Suppression
 * outranks consent and applies to required categories too, because bounces and complaints damage
 * the sending domain's reputation and delay OTPs for everyone. Keyed on the address, not the user,
 * since addresses can be shared, reassigned or bounce before attaching to an account.
 * Rows come from provider webhooks (`bounce`, `complaint`), reported unsubscribes, and `manual` entries.
 */
export const emailSuppressions = pgTable(
  "email_suppressions",
  {
    id: serial("id").primaryKey(),
    /**
     * Stored lower-cased and trimmed by the writer. Reads are equality checks, so an unnormalised
     * value would silently let the send proceed.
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
     * One row per address. The first suppression wins; a later `unsubscribe` must not overwrite an
     * earlier `bounce`.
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

/**
 * One send: what was said, to which category, and what became of it.
 * `scope` makes platform-wide sends explicit. The CHECK requires
 * scope = 'platform' with workspace_id IS NULL, and scope = 'tenant' with workspace_id IS NOT NULL,
 * so a tenant send without a workspace cannot be stored.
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
     * Any category, optional or required (e.g. an `account_security` reset notice). Consent rules
     * apply when the audience is resolved.
     */
    category: varchar("category", { length: 32 }).notNull(),
    subject: text("subject").notNull(),
    /**
     * The preheader: the grey text a mail client shows after the subject. Null lets the client show
     * the start of the body.
     */
    preheader: text("preheader"),
    /**
     * Plain text as the operator typed it, including merge tags. `{{first_name}}` is resolved per
     * recipient at delivery time.
     */
    body: text("body").notNull(),
    /** draft | queued | sending | completed | failed */
    status: varchar("status", { length: 16 }).default("draft").notNull(),
    /**
     * Resolved at creation and never recomputed: the number the operator was shown. Compare with
     * `sent_count` and `failed_count`.
     */
    recipientCount: integer("recipient_count").default(0).notNull(),
    /**
     * Incremented in SQL (`SET sent_count = sent_count + 1`), never read-modify-written, so
     * concurrent delivery jobs do not lose increments.
     */
    sentCount: integer("sent_count").default(0).notNull(),
    failedCount: integer("failed_count").default(0).notNull(),
    /**
     * Unique idempotency key for campaign creation, derived by the caller from the composed content,
     * so resubmitting the same draft returns the existing campaign.
     */
    idempotencyKey: text("idempotency_key").notNull(),
    createdBy: varchar("created_by").references(() => users.id, { onDelete: "set null" }),
    /** Denormalised so the archive still names its author after an admin account is removed. */
    createdByEmail: text("created_by_email"),
    lastError: text("last_error"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    /**
     * Set once by the last delivery job to finish. The claim is an UPDATE guarded by
     * `WHERE completed_at IS NULL AND <all jobs accounted for>`, so exactly one finisher wins.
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

/**
 * One row per recipient per campaign: the lasting record of who was mailed, at which address, with
 * which unsubscribe token. `email_outbox` is the queue and is pruned after 30 days.
 */
export const emailSends = pgTable(
  "email_sends",
  {
    id: serial("id").primaryKey(),
    campaignId: integer("campaign_id")
      .notNull()
      .references(() => emailCampaigns.id, { onDelete: "cascade" }),
    /**
     * Nullable, because a campaign may go to an operational mailbox that is not a user.
     */
    userId: varchar("user_id").references(() => users.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    providerMessageId: text("provider_message_id"),
    /**
     * Unique per recipient. The token is the only credential for one-click unsubscribe, so it comes
     * from a CSPRNG, never the user id or a counter.
     */
    unsubscribeToken: text("unsubscribe_token").notNull(),
    /**
     * The recipient's name at fan-out, for merge tags and as the record of who was addressed.
     * Refreshed from `users` at delivery time when the user still exists.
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
     * One row per person per campaign, so re-running a fan-out that died halfway is safe.
     */
    uniqueIndex("idx_email_sends_campaign_user").on(table.campaignId, table.userId),
    index("idx_email_sends_campaign").on(table.campaignId),
    index("idx_email_sends_email").on(table.email),
  ],
);
export type EmailSendRow = typeof emailSends.$inferSelect;

/**
 * What the provider reported for one send. Append-only, so the order of events (e.g. delivered,
 * then complaint) is kept. `workspace_id` is denormalised from the campaign for tenant-scoped reads.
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
    /** Provider payload detail, e.g. the clicked URL or bounce diagnostic. Never rendered as HTML. */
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

/**
 * Every inbound email received, and what it was threaded onto. Stored before threading, so an
 * unmatched message is still recorded. Threading uses the RFC-5322 `message_id`, `in_reply_to` and
 * `references` headers, falling back to a `PP-XXXXXX` reference scan. `references` is kept verbatim
 * because its order matters.
 */
export const inboundEmails = pgTable(
  "inbound_emails",
  {
    id: serial("id").primaryKey(),
    workspaceId: varchar("workspace_id", { length: 64 }),
    /**
     * The RFC-5322 Message-ID; unique where present, which makes ingestion idempotent across webhook
     * retries. Nullable because malformed mail may lack one and must not be dropped.
     */
    messageId: text("message_id"),
    inReplyTo: text("in_reply_to"),
    /** The full References header, verbatim. Space-separated Message-IDs, oldest first. */
    references: text("references"),
    fromAddress: text("from_address").notNull(),
    /** Stored as arrays, because a message can have several recipients. */
    toAddresses: jsonb("to_addresses").$type<string[]>().default([]).notNull(),
    ccAddresses: jsonb("cc_addresses").$type<string[]>().default([]).notNull(),
    subject: text("subject"),
    /**
     * NULL means the message had no such body. Never write a placeholder, which would be
     * indistinguishable from customer text.
     */
    textBody: text("text_body"),
    htmlBody: text("html_body"),
    hasAttachments: boolean("has_attachments").default(false).notNull(),
    /** What this was threaded onto. Both NULL means unmatched, which is a valid outcome. */
    conversationId: varchar("conversation_id", { length: 64 }),
    ticketId: integer("ticket_id"),
    /**
     * Which rule established the thread: `in_reply_to` | `references` | `ticket_reference` | `none`.
     */
    threadedBy: varchar("threaded_by", { length: 24 }),
    /** When threading finished. NULL means received but not yet processed. */
    processedAt: timestamp("processed_at"),
    /** Set when parsing or threading failed. */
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
 * Legacy email-OTP storage, superseded by `contactVerifications`. Nothing writes here;
 * `/api/auth/verify-otp` falls back to it for in-flight signups. Safe to drop once empty.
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
 * Contact-verification codes for email and phone, one live code per channel per user. Codes are
 * bcrypt-hashed and attempts are counted, following the CBN device-reactivation OTP on `users`.
 */
export const contactVerifications = pgTable(
  "contact_verifications",
  {
    id: serial("id").primaryKey(),
    userId: varchar("user_id").notNull(),
    /** EMAIL | PHONE. One live code per channel per user. */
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

// Every admin action is recorded here. Immutable: no UPDATE/DELETE allowed.
export const adminAuditLogs = pgTable("admin_audit_logs", {
  id: serial("id").primaryKey(),
  /**
   * A globally unique handle for one audit line, quotable in regulator correspondence or a SIEM
   * where a serial `id` is ambiguous across environments. Nullable only for the migration, which
   * backfills existing rows.
   */
  logId: uuid("log_id").defaultRandom(),
  adminId: text("admin_id").notNull(),       // the acting admin's `users.id`
  /**
   * The acting officer's staff ID (e.g. `PP-2026-0012`), copied at write time so the immutable line
   * stays true after the profile changes. Null on rows written before staff IDs existed.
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

/**
 * The staffing record behind an admin account: identity, not permission. Privilege stays on the
 * `users` booleans, so a row here grants nothing and is kept after demotion so old audit rows still
 * resolve. `status` controls console access and is separate from `users.isSuspended`, because an
 * admin is also a customer and their wallet must not freeze with their console access.
 */
export const adminProfiles = pgTable("admin_profiles", {
  id: serial("id").primaryKey(),
  /**
   * Staff ID, e.g. `PP0234`. Unique and never reissued. See api-server/src/admin/staffId.ts for the format.
   */
  staffId: text("staff_id").notNull(),
  /**
   * Ids this officer previously held, oldest first (e.g. from the `PP-YYYY-NNNN` format). Lets
   * append-only audit rows under an old id still resolve, and stops allocation reissuing a retired id.
   */
  previousStaffIds: jsonb("previous_staff_ids").$type<string[]>().notNull().default([]),
  /** The `users` row this record belongs to. One profile per admin. */
  userId: varchar("user_id").notNull().references(() => users.id),
  /** The staffing name an audit line resolves to. Not the customer-editable profile name. */
  fullName: text("full_name").notNull(),
  /** Work address the account was issued to. Kept even if the login email later changes. */
  corporateEmail: text("corporate_email").notNull(),
  /** Closed list; see ADMIN_DEPARTMENTS. */
  department: text("department").notNull(),
  /** ACTIVE | SUSPENDED. Console access, enforced in the admin gate. */
  status: text("status").notNull().default("ACTIVE"),
  /**
   * The role recorded at issue (`SUPER_ADMIN`, `COMPLIANCE`, ...). Advisory only, refreshed on role
   * change; permission checks read the `users` booleans.
   */
  roleId: text("role_id").notNull(),
  /** The staff ID of the admin who created this record, when one did. Null for backfill. */
  createdByStaffId: text("created_by_staff_id"),
  /**
   * When the name stopped being editable by its owner. Null means never signed in, so the invitee
   * can still fix a typo; set at first sign-in, after which changes go through
   * `admin_name_change_requests`. Existing profiles were backfilled to `now()`.
   */
  nameLockedAt: timestamp("name_locked_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => [
  // One staff ID, for ever, so the audit trail names one officer.
  uniqueIndex("admin_profiles_staff_id_idx").on(t.staffId),
  // One profile per admin, so "the acting officer's staff ID" has a single answer.
  uniqueIndex("admin_profiles_user_id_idx").on(t.userId),
  index("admin_profiles_status_idx").on(t.status),
  index("admin_profiles_department_idx").on(t.department),
]);

export type AdminProfile = typeof adminProfiles.$inferSelect;
export type InsertAdminProfile = typeof adminProfiles.$inferInsert;

/**
 * A staff member's request to correct their own name, decided by a super admin. Admins cannot edit
 * their own names, because audit lines name them. Separate from `profile_change_requests`, whose
 * COMPLIANCE reviewer, `users`-only patch and per-user pending index do not fit; see
 * `migrate_admin_name_requests.ts`. Name only: department and role are assignments, not corrections.
 */
export const adminNameChangeRequests = pgTable("admin_name_change_requests", {
  id: serial("id").primaryKey(),
  /** No FK, matching `profile_change_requests`: a request is history and outlives the account. */
  userId: varchar("user_id").notNull(),
  /** Their staff id when they asked, so the row is legible without a join. */
  staffId: text("staff_id"),
  /**
   * The requested name. Applied from here on approval, never from the reviewer's request body.
   */
  requestedFullName: text("requested_full_name").notNull(),
  /**
   * The name when they asked, recorded so the approved change is exactly the one reviewed.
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
   * One pending request per staff member. Partial, so decided requests remain as history.
   */
  uniqueIndex("admin_name_request_one_pending_idx")
    .on(t.userId)
    .where(sql`status = 'PENDING'`),
  index("admin_name_request_queue_idx").on(t.createdAt),
]);

export type AdminNameChangeRequest = typeof adminNameChangeRequests.$inferSelect;

// Two fee rates per transfer amount range:
//   standard_fee: full price (gateway cost + PulsePay margin)
//   token_fee: break-even price (gateway + stamp duty; zero margin)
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

// Referrer-referee relationships and the cash reward owed to each side.
// Lifecycle (state machine in artifacts/api-server/src/referral.ts):
//   pending: logged at signup, milestone not yet met.
//   earned: milestone met (BVN verified and a completed credit ≥ threshold); amounts frozen, no money moved.
//   paid: both wallets credited, one ledger row per side.
//   rejected: declined by an operator, reason recorded.
//   completed: legacy terminal status from the old token-only scheme. Treated as settled and never
//   migrated to `earned`, which would owe historical referrals cash.
// The unique index on referee_id means a user can be referred only once.
export const referrals = pgTable(
  "referrals",
  {
    id: serial("id").primaryKey(),
    referrerId: text("referrer_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    refereeId: text("referee_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    status: text("status").default("pending").notNull(),  // pending | earned | paid | rejected | completed (legacy)
    // Set when the milestone was met, under either scheme.
    completedAt: timestamp("completed_at"),
    // Legacy token award, kept for auditing old rows. The cash reward path never writes it.
    tokensAwarded: integer("tokens_awarded").default(0).notNull(),
    createdAt: timestamp("created_at").defaultNow(),

    // Cash reward per side, frozen at `earned` from the operator control, so later control changes
    // do not re-price it and the amount never comes from a client request.
    referrerRewardNgn: numeric("referrer_reward_ngn", { precision: 12, scale: 2 }).default("0.00").notNull(),
    refereeRewardNgn: numeric("referee_reward_ngn", { precision: 12, scale: 2 }).default("0.00").notNull(),
    earnedAt: timestamp("earned_at"),

    // Two-step payout audit.
    approvedAt: timestamp("approved_at"),
    approvedBy: text("approved_by"),        // admin user id, or "system:auto_payout"
    paidAt: timestamp("paid_at"),
    rejectedAt: timestamp("rejected_at"),
    rejectedBy: text("rejected_by"),
    rejectionReason: text("rejection_reason"),
    // The ledger rows written for each side, so a payout traces to the customer's statement.
    referrerTransactionId: integer("referrer_transaction_id"),
    refereeTransactionId: integer("referee_transaction_id"),
  },
  (t) => [uniqueIndex("referrals_referee_unique").on(t.refereeId)]
);

export type Referral = typeof referrals.$inferSelect;

// Messages from users who are not logged in (support page visible to all).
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

// Compliance audit logs. Every webhook event, manual override and limit trigger writes a row.
// Append-only, enforced by a BEFORE UPDATE OR DELETE trigger installed by runFraudMigration()
// (server/migrate_fraud.ts).
/**
 * Restrictions and tier changes PulsePay applied locally, and what 9PSB did about them. 9PSB has
 * `wallet_upgrade` and `change_wallet_status` but no API for a downgrade or custom limit, so this is
 * mainly the record of whether the provider was told and why not. Mutable, unlike the append-only
 * `compliance_audit_logs`; a PND application writes to both.
 */
/**
 * High-value transaction flags: an account crossed a monitoring threshold, and an officer's review.
 * Not `fraud_alerts`, which is append-only and holds rule-engine verdicts; a flag asserts nothing is
 * wrong, and its review state must be updatable.
 */
/**
 * A Tier 3 customer's request for Premium VIP limits, and the admin decision. The grant lives on
 * `users` (`premium_vip_*`) for the money path; requests live here so reapplications keep their
 * history. Same shape as `high_value_flags`. The document key is separate from
 * `users.kyc_doc_path`, so a signed token for one document cannot redeem the other and an upload
 * cannot overwrite the Tier 3 proof of address.
 */
export const limitUpgradeRequests = pgTable(
  "limit_upgrade_requests",
  {
    id: serial("id").primaryKey(),
    userId: varchar("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    /** PENDING_VIP_REVIEW | APPROVED | REJECTED. Text, per the no-pgEnum convention. */
    status: text("status").default("PENDING_VIP_REVIEW").notNull(),
    /** Storage key of the proof of address. Never a URL; see StorageService. */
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
     * At most one open request per customer. `submitLimitUpgradeRequest` inserts and catches 23505
     * to answer ALREADY_PENDING. Declared here as well as in `migrate_limit_upgrade.ts` so
     * `drizzle push` produces the same schema.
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
    /** What was measured: the single amount, or the cumulative total for the window. */
    observedAmount: numeric("observed_amount", { precision: 18, scale: 2 }).notNull(),
    /** The threshold that was crossed, snapshotted. */
    thresholdAmount: numeric("threshold_amount", { precision: 18, scale: 2 }).notNull(),
    /** The customer's KYC tier when it fired, for context on review. */
    kycTier: integer("kyc_tier"),
    /**
     * True when the observed amount was still within the customer's own tier limit. The ₦100,000
     * single and ₦200,000 daily thresholds equal Tier 2's limits, so this separates normal use from
     * unusual activity.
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
     * One open flag per user per trigger, so a crossed cumulative threshold does not re-fire on every
     * payment. Partial on `status = 'open'` so a new flag can be raised after review.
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
    /** `psb` for 9PSB, `swerv` for the card issuer. */
    provider: varchar("provider", { length: 32 }).notNull(),
    /**
     * What we are trying to make true at the provider: `tier_sync`, `pnd_apply` / `pnd_lift`
     * (Post No Debit), or `restriction_apply` / `restriction_lift`.
     */
    operation: varchar("operation", { length: 32 }).notNull(),
    /**
     * JSON detail of the intent (target tier, reason, account number). Must not contain BVN, NIN,
     * document images or other KYC data; the provider call rebuilds those from `users`, as
     * `card_kyc_sync` does.
     */
    detail: jsonb("detail").notNull().default({}),
    /**
     * pending: not yet attempted. synced: provider accepted. failed: attempts exhausted, needs a human.
     * skipped: not sent, `lastError` says why. unsupported: the provider has no endpoint, so someone
     * must act at the provider by hand.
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
    // Everything ever tried for this customer: the compliance view.
    index("compliance_sync_logs_user_idx").on(table.userId, table.createdAt),
    /*
     * Not unique on (user_id, provider, operation): PND is applied and lifted repeatedly, and
     * compliance must see each event in sequence.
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

// Fraud and transaction-risk alerts: one row per money movement scoring at or above the review
// threshold. The detection record is never modified (enforced by a database trigger); admin
// decisions go in fraud_alert_reviews and the latest review is the current state.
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
  /** ALLOW | REVIEW | BLOCK: what the engine decided at the time. */
  decision: text("decision").notNull(),
  /**
   * JSON of the computed signal values behind the score; the evidence a reviewer needs.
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

// An admin's decision about an alert. Append-only, so who cleared it, when and why survives a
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

// Business (KYB) verification. A business account has no balance or spend ceiling, so:
// submission creates a PENDING row and grants nothing (users.account_type is untouched);
// approval is a separate admin action recorded with the reviewer's id; `status` is the only mutable column.
// 9PSB WaaS v3.1 corporate endpoints (/corporates/submit, /corporates/status?tin=, /corporates/update)
// are not wired up yet; `providerRef` and `providerStatus` will hold that state.
export const businessVerifications = pgTable("business_verifications", {
  id: serial("id").primaryKey(),
  userId: varchar("user_id").notNull(),
  /** Registered business name, as it appears on the CAC certificate. */
  businessName: text("business_name").notNull(),
  /** CAC registration number (RC/BN). */
  registrationNumber: text("registration_number").notNull(),
  /** Tax Identification Number. 9PSB keys corporate status lookups on this. */
  tin: text("tin"),
  businessType: text("business_type"),          // LTD | BN | NGO | PLC | OTHER
  incorporationDate: text("incorporation_date"),
  businessAddress: text("business_address"),
  /*
   * 9PSB `corporates/submit` requires email, phoneNo, industrialSector and the contact person's
   * names, and answers a generic "Validation failed" when one is empty. They are collected from the
   * customer. Nullable in the table, required at the submit route.
   */
  businessEmail: text("business_email"),
  businessPhone: text("business_phone"),
  /** 9PSB's `industrialSector`. Free text; 9PSB publish no enumeration. */
  industrialSector: text("industrial_sector"),
  contactPersonFirstName: text("contact_person_first_name"),
  contactPersonLastName: text("contact_person_last_name"),
  /**
   * JSON array of directors. BVNs are encrypted, never raw: `business/directors.ts` encrypts each
   * with the AES-256-GCM helper used for `users.bvn_encrypted` and keeps only the last four digits.
   * Entry shape: firstName, lastName, otherNames?, address, gender, dateOfBirth, email, phoneNo,
   * bvnEncrypted, bvnLast4, role?, plus optional identification fields.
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

// A customer's request to correct their name or date of birth, approved or refused by an admin.
// Same conventions as `business_verifications`. Not append-only (`status` moves); the
// tamper-evident record of the decision is in `admin_audit_logs`.
export const profileChangeRequests = pgTable("profile_change_requests", {
  id: serial("id").primaryKey(),
  userId: varchar("user_id").notNull(),
  /**
   * JSON array of `FieldChange` (field, label, from, to). The before value is stored at submission
   * so the reviewer approves exactly the diff the customer asked for.
   */
  changes: text("changes").notNull(),
  /** Why the customer needs it. Mandatory; see REASON_MIN_LENGTH. */
  reason: text("reason").notNull(),
  /**
   * PENDING | PROCESSING | APPROVED | REJECTED | WITHDRAWN. Approval moves the request to PROCESSING,
   * preconditions are re-checked against live state, and only then is the name applied. A failure
   * leaves the existing name untouched and ends in REJECTED.
   */
  status: text("status").default("PENDING").notNull(),
  /**
   * Storage key for the supporting document (NIN slip, voter's card, passport, affidavit), never a
   * public URL. Admins view it through the 60-second HMAC-signed token used for KYC documents; the
   * admin API's `documentUrl` is that short-lived token.
   */
  documentKey: text("document_key"),
  /** NIN_SLIP | VOTERS_CARD | PASSPORT | DRIVERS_LICENCE | COURT_AFFIDAVIT | OTHER */
  documentType: text("document_type"),
  /**
   * Storage key for the customer's signed, dated letter instructing PulsePay to correct the name;
   * never a public URL. `document_key` is the evidence, this is the instruction. Replaces the old
   * consent_email / consent_given_at / consent_statement columns, which stay in the database but
   * not the model. Served through the same 60-second signed token as `document_key`.
   */
  authorisationLetterKey: text("authorisation_letter_key"),
  /**
   * Why verification failed, for operators only. `review_note` is shown to the customer, who gets
   * a fixed sentence instead of technical detail.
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
   * At most one request in flight (PENDING or PROCESSING) per customer. A partial unique index,
   * because a handler check cannot see another transaction's uncommitted insert.
   */
  onePending: uniqueIndex("profile_change_requests_one_pending_idx")
    .on(t.userId)
    .where(sql`status IN ('PENDING', 'PROCESSING')`),
}));
export type ProfileChangeRequest = typeof profileChangeRequests.$inferSelect;

// One row per attempted card state change, whoever initiated it: customer, admin, fraud engine,
// maintenance cron, or the issuer via webhook. Records who asked, what was sent and what came back.
// Append-only, enforced by a database trigger.
export const cardLifecycleEvents = pgTable("card_lifecycle_events", {
  id: serial("id").primaryKey(),
  /** The issuer card id. Not a FK, so the row outlives the card record. */
  cardId: text("card_id").notNull(),
  /** Card owner, for investigation joins. */
  userId: varchar("user_id").notNull(),
  /** FREEZE | UNFREEZE | TERMINATE | RECONCILE */
  action: text("action").notNull(),
  /** CUSTOMER | ADMIN | FRAUD_ENGINE | SYSTEM | ISSUER_WEBHOOK */
  actorType: text("actor_type").notNull(),
  /** userId / adminId / "SYSTEM". Never null. */
  actorId: text("actor_id").notNull(),
  /** Why. Mandatory for admin actions so there are no silent changes. */
  reason: text("reason"),
  /** Free-text investigation note. */
  note: text("note"),
  previousStatus: text("previous_status").notNull(),
  newStatus: text("new_status").notNull(),
  /** The exact issuer operation attempted, e.g. "POST /cards/{id}/block". */
  providerOperation: text("provider_operation"),
  /** SUCCESS | FAILED | SKIPPED | UNKNOWN. SKIPPED covers mock/local-only cards. */
  providerOutcome: text("provider_outcome"),
  /** Verbatim provider response or error, truncated. */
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

// Compliance document vault: metadata only, files referenced by URL.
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



// Dual control (four eyes): a draft admin action that takes effect only after a second admin
// approves it. See artifacts/api-server/src/fourEyes.ts. Not append-only, because `state` moves
// from PENDING to APPROVED to EXECUTED; admin_audit_logs holds the tamper-evident record.
export const adminPendingActions = pgTable("admin_pending_actions", {
  id: serial("id").primaryKey(),
  // Stable identifier for the kind of action, e.g. USER_BALANCE_ADJUST, so a route rename does
  // not orphan history.
  actionKey: text("action_key").notNull(),
  method: text("method").notNull(),
  path: text("path").notNull(),
  targetType: text("target_type"),
  targetId: text("target_id"),
  // The exact request body and its fingerprint. The fingerprint ties an approval to this payload,
  // so approving "credit ₦100" cannot execute "credit ₦10,000,000".
  payload: text("payload").notNull(),
  fingerprint: text("fingerprint").notNull(),
  // Why. Required for later review.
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
  // An approval granted last month must not still be spendable today.
  expiresAt: timestamp("expires_at").notNull(),
  requestIp: text("request_ip"),
});

export type AdminPendingAction = typeof adminPendingActions.$inferSelect;
export type InsertAdminPendingAction = typeof adminPendingActions.$inferInsert;

/**
 * Manual balance adjustments as a reviewed request: who asked, why, on what evidence, who decided,
 * whether a rule was overridden, and which ledger entry resulted. Separate from
 * `admin_pending_actions` so evidence is a required field and the ledger entry is joinable.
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

  /** Why this adjustment is owed. Required. */
  reason: text("reason").notNull(),
  /**
   * What backs the claim: a ticket reference, provider statement line or complaint id. Distinct
   * from `reason` (justification versus evidence) and also required.
   */
  evidence: text("evidence").notNull(),
  /** For a refund, the transaction it refunds. Drives the duplicate-refund guard. */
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
   * Whether a Super Admin bypassed a rule that would otherwise have refused this, with the named
   * rules in `overrideKinds`, so an override is visibly an override.
   */
  overrideUsed: boolean("override_used").default(false).notNull(),
  /** Comma-separated `OverrideKind` values: SELF_APPROVAL, EXPIRED_REQUEST. */
  overrideKinds: text("override_kinds"),

  /** The wallet ledger row this adjustment produced. */
  executedTransactionId: integer("executed_transaction_id"),
  executedAt: timestamp("executed_at"),
  /**
   * True when the approval was a rehearsal by or against a test account and moved no money.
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
   * One adjustment per produced ledger row, so one approval cannot move money twice. Partial
   * because it is null until execution.
   */
  uniqueExecutedTransaction: uniqueIndex("balance_adjustment_requests_executed_txn_key")
    .on(t.executedTransactionId)
    .where(sql`executed_transaction_id IS NOT NULL`),
}));

export type BalanceAdjustmentRequest = typeof balanceAdjustmentRequests.$inferSelect;
export type InsertBalanceAdjustmentRequest = typeof balanceAdjustmentRequests.$inferInsert;


// Admin WebAuthn/FIDO2 credentials. Separate from the single-credential webauthn_* columns on
// `users`, because an admin needs several keys. See artifacts/api-server/src/adminWebauthn.ts.
export const adminWebauthnCredentials = pgTable("admin_webauthn_credentials", {
  id: serial("id").primaryKey(),
  userId: text("user_id").notNull(),
  // Base64url, as the browser reports it. Unique, because a duplicate authenticator's stale
  // counter would make later assertions look like a clone.
  credentialId: text("credential_id").notNull().unique(),
  publicKey: text("public_key").notNull(),
  counter: integer("counter").notNull().default(0),
  deviceLabel: text("device_label"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  lastUsedAt: timestamp("last_used_at"),
  // Soft delete, so key removal stays in the account's security history.
  revokedAt: timestamp("revoked_at"),
});

export type AdminWebauthnCredential = typeof adminWebauthnCredentials.$inferSelect;

// The WebAuthn challenge, stored in the database rather than the session: at login there is no
// admin session, the API runs several replicas, and a challenge must be usable exactly once.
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


// QR code acceptance (9PSB WaaS §QR): the merchant identity 9PSB issue us, and the codes under it.
// A scan returns only a `subMerchantNo`, so the unique `qr_codes.sub_merchant_no` mapping is what
// attributes a code to a user. Not a ledger: money received against a code is credited through the
// normal inbound-credit path into `transactions`.

export const qrMerchants = pgTable("qr_merchants", {
  id: serial("id").primaryKey(),
  userId: varchar("user_id").notNull(),
  // 9PSB's identifier, e.g. "M0000033800". Globally unique.
  merchantNo: text("merchant_no").notNull(),
  // Snapshot of what 9PSB hold. Not overwritten when the user edits business details, so a
  // mismatch stays visible.
  name: text("name").notNull(),
  email: text("email"),
  address: text("address"),
  tin: text("tin").notNull(),
  // The 9PSB wallet NUBAN that settlements land in, so the destination can be checked against
  // `virtual_accounts` without a provider call.
  accountNo: text("account_no").notNull(),
  accountName: text("account_name"),
  // Who absorbs the NIBSS QR fee, as 9PSB recorded it, not as we requested it.
  merchantBearsFee: boolean("merchant_bears_fee").default(true).notNull(),
  status: text("status").default("ACTIVE").notNull(), // ACTIVE | DISABLED
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => ({
  merchantNoIdx: uniqueIndex("qr_merchants_merchant_no_idx").on(t.merchantNo),
  // One merchant registration per user, so codes are not split across two 9PSB identities.
  userIdx: uniqueIndex("qr_merchants_user_idx").on(t.userId),
  tinIdx: index("qr_merchants_tin_idx").on(t.tin),
}));

export type QrMerchant = typeof qrMerchants.$inferSelect;

export const qrCodes = pgTable("qr_codes", {
  id: serial("id").primaryKey(),
  userId: varchar("user_id").notNull(),
  merchantNo: text("merchant_no").notNull(),
  // Unique per code; scans resolve against it, which makes inbound QR payments attributable.
  subMerchantNo: text("sub_merchant_no").notNull(),
  // Our own reference and the source of truth for correlation. 9PSB's dynamic-QR reply can echo a
  // different reference, so `provider_reference` is stored separately.
  reference: text("reference").notNull(),
  providerReference: text("provider_reference"),
  type: text("type").notNull(), // FIXED | DYNAMIC
  // The EMVCo/NIBSS TLV payload, not an image or URL despite the name. 9PSB have no "get my codes"
  // endpoint, so losing this means the code cannot be redisplayed.
  codeUrl: text("code_url").notNull(),
  // Fixed-2 money string. NULL means the payer chooses; never '0.00'.
  fixedAmount: text("fixed_amount"),
  // Dynamic-code order identifiers. Absent (null) for fixed codes.
  orderNo: text("order_no"),
  orderSn: text("order_sn"),
  // What the merchant calls this code, e.g. a branch, till or customer name.
  label: text("label"),
  status: text("status").default("ACTIVE").notNull(), // ACTIVE | DISABLED
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => ({
  subMerchantNoIdx: uniqueIndex("qr_codes_sub_merchant_no_idx").on(t.subMerchantNo),
  userIdx: index("qr_codes_user_idx").on(t.userId),
  merchantNoIdx: index("qr_codes_merchant_no_idx").on(t.merchantNo),
  // Not unique: a batch reference is shared by its codes, and two users may mint the same string.
  userReferenceIdx: index("qr_codes_user_reference_idx").on(t.userId, t.reference),
  orderSnIdx: index("qr_codes_order_sn_idx").on(t.orderSn),
}));

export type QrCode = typeof qrCodes.$inferSelect;

export const QR_TYPE_FIXED = "FIXED" as const;
export const QR_TYPE_DYNAMIC = "DYNAMIC" as const;
export const QR_STATUS_ACTIVE = "ACTIVE" as const;
export const QR_STATUS_DISABLED = "DISABLED" as const;


// Biller brands (telcos, DISCOs, cable TV): the catalogue of things a customer can pay, served to
// both clients so a logo fix or new biller needs no app release.
// The drawn tile (`mark`, `bg_color`, `fg_color`) renders instantly and `logo_url` replaces it once
// decoded; if the logo never arrives the tile stays, so there is never an empty square.
// Brandfetch resolves logos by `domain`; `logo_url` is the composed CDN address, so clients need no
// provider config. `logo_checked_at` and `logo_ok` stop unresolvable domains being retried on every render.

export const billerBrands = pgTable("biller_brands", {
  id: serial("id").primaryKey(),
  /**
   * The identifier the payment APIs expect, e.g. "MTN", "IKEJA", "DSTV". Sent to the provider on a
   * purchase, so never rename it; the customer-facing string is `label`.
   */
  billerId: varchar("biller_id").notNull(),
  /** network | cable | disco */
  kind: varchar("kind").notNull(),
  /** What the customer reads. Safe to change, e.g. 9mobile trading as T2. */
  label: text("label").notNull(),
  /** Long name, shown as a subtitle. DISCOs use it for coverage areas. */
  hint: text("hint"),

  /** The brand's own domain, e.g. "mtn.ng". The input to logo resolution. */
  domain: text("domain"),
  /**
   * An operator-hosted logo that always wins over the composed Brandfetch URL, for billers Brandfetch
   * has no usable record for (Glo, T2, several DISCOs). The refresh job never overwrites a row that
   * has one. Null means use `logo_url`. `_dark` is the dark-theme variant; when null the light custom
   * logo is used on both themes.
   */
  customLogoUrl: text("custom_logo_url"),
  customLogoUrlDark: text("custom_logo_url_dark"),
  /** Fully-composed logo URL. Built server-side so no client holds provider config. */
  logoUrl: text("logo_url"),
  /**
   * The dark-theme logo URL. The theme is baked into the CDN URL, so clients need both and pick per render.
   */
  logoUrlDark: text("logo_url_dark"),
  /** When the URLs were last composed. */
  logoCheckedAt: timestamp("logo_checked_at"),
  /**
   * Whether a human vouched for this URL; not a server check. Brandfetch blocks datacenter requests,
   * so there is no server-side probe (see `billers/brandLogo.ts`). True when an operator pastes a URL,
   * otherwise null.
   */
  logoOk: boolean("logo_ok"),

  /** Up to 4 characters drawn in the tile, in the brand's own casing. */
  mark: text("mark"),
  bgColor: text("bg_color"),
  fgColor: text("fg_color"),

  isActive: boolean("is_active").default(true).notNull(),
  sortOrder: integer("sort_order").default(0).notNull(),
  updatedBy: varchar("updated_by"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => ({
  // One record per biller.
  billerIdIdx: uniqueIndex("biller_brands_biller_id_idx").on(t.billerId),
  kindIdx: index("biller_brands_kind_idx").on(t.kind),
}));

export type BillerBrand = typeof billerBrands.$inferSelect;

export const BILLER_KIND_NETWORK = "network" as const;
export const BILLER_KIND_CABLE = "cable" as const;
export const BILLER_KIND_DISCO = "disco" as const;


// Brand catalogue for merchants a customer's card was used at. Unlike the closed, hand-seeded
// `biller_brands`, this set is open: rows are discovered from transactions, keys are derived from
// descriptors and domains are lookup results, hence `resolutionSource`, `resolutionScore` and `reviewNeeded`.
export const cardMerchants = pgTable("card_merchants", {
  id: serial("id").primaryKey(),
  /**
   * The normalised descriptor, lowercase alphanumerics only (e.g. "netflix"), derived by
   * `cards/merchantDescriptor.ts`. Collapses "POS-NETFLIX-US" and "NETFLIX.COM" onto one row.
   */
  merchantKey: text("merchant_key").notNull(),
  /**
   * What the customer reads, e.g. "Netflix". Seeded by the parser and editable by an operator; a
   * refresh never overwrites it, and it is never fed back into resolution.
   */
  label: text("label").notNull(),
  /** The raw descriptor this row was first discovered from, for audit. */
  sampleDescriptor: text("sample_descriptor"),
  /** Merchant Category Code, when the provider sent one. */
  mcc: text("mcc"),

  /** The brand's domain. Null means unresolved; show the drawn tile. */
  domain: text("domain"),
  logoUrl: text("logo_url"),
  logoUrlDark: text("logo_url_dark"),
  logoCheckedAt: timestamp("logo_checked_at"),
  /**
   * Whether a human vouched for this URL, as on `biller_brands`. There is no server-side probe
   * because Brandfetch blocks datacenter traffic. See `billers/brandLogo.ts`.
   */
  logoOk: boolean("logo_ok"),

  /**
   * How the domain was found, so a wrong logo can be explained from the row.
   * descriptor: the merchant's own domain was in the descriptor. exact: brand search matched the
   * parsed label. prefix: matched only on a leading prefix (weaker). operator: set by a human.
   * unresolved: nothing met the bar; not an error.
   */
  resolutionSource: text("resolution_source"),
  /** The brand-search relevance score behind `resolutionSource`, for tuning. */
  resolutionScore: numeric("resolution_score", { precision: 10, scale: 2 }),
  /** When resolution last ran, so misses are retried on a schedule, not per render. */
  resolvedAt: timestamp("resolved_at"),
  /**
   * Flagged for a human to confirm. Set for the weaker `prefix` matches.
   */
  reviewNeeded: boolean("review_needed").default(false).notNull(),

  /** Up to 4 characters drawn in the tile when there is no logo. */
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
  // One row per merchant key.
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
 * Debit cards a customer keeps for one-tap wallet funding. Only Flutterwave's reusable
 * `authorization.token` is stored, encrypted with `encryptPii` (AES-256-GCM, `KYC_ENCRYPTION_KEY`),
 * because it is a bearer credential; never the PAN, CVV or typed expiry. `last4`, `brand`, `issuer`
 * and expiry are in clear for recognition. Dedupe uses `tokenFingerprint` (SHA-256 of the token),
 * since AES-GCM ciphertext differs each time; the unique index is per user.
 */
export const fundingCards = pgTable("funding_cards", {
  id: serial("id").primaryKey(),
  userId: varchar("user_id").notNull().references(() => users.id),
  /** Which gateway issued the token. Today always "flutterwave". */
  provider: text("provider").default("flutterwave").notNull(),
  /**
   * The gateway's reusable authorization, AES-256-GCM encrypted. Never returned, logged or indexed;
   * decrypted only when a tokenized charge is sent.
   */
  tokenEncrypted: text("token_encrypted").notNull(),
  /** SHA-256 of the plaintext token. Dedupe key only; not chargeable. */
  tokenFingerprint: text("token_fingerprint").notNull(),
  /** Last four digits, for recognition. Safe to display. */
  last4: text("last4"),
  /** visa | mastercard | verve, as the provider reported it. */
  brand: text("brand"),
  /** The issuing bank, when the provider names it. */
  issuer: text("issuer"),
  expMonth: text("exp_month"),
  expYear: text("exp_year"),
  /**
   * Whether this token may still be charged. Set false, not deleted, when a charge is refused for a
   * permanent reason (expired card, revoked mandate), so the customer sees why and it is never retried.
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
  // One row per (customer, card), keyed on the digest, not the token.
  uniqueIndex("funding_cards_user_fingerprint_idx").on(t.userId, t.tokenFingerprint),
  // The picker's query: this customer's usable cards, most recently used first.
  index("funding_cards_user_active_idx").on(t.userId, t.isActive, t.lastUsedAt),
]);

export type FundingCard = typeof fundingCards.$inferSelect;

/** Reasons a stored token stops being chargeable. Text, per the no-pgEnum convention. */
export const FUNDING_CARD_EXPIRED = "expired" as const;
export const FUNDING_CARD_REVOKED = "revoked" as const;
export const FUNDING_CARD_FORGOTTEN = "forgotten_by_customer" as const;



// PulsePay-owned bill catalogue: which billers and packages exist, their names, grouping, order,
// visibility, retail price and which provider vends each. The provider remains authoritative for
// its cost and the vend itself. See `billCatalogue/README.md`.
// Relational rather than JSON in `bank_controls`, so a mapping key that matches no product or two
// billers sharing one provider id is caught by constraints.
// `is_active` marks a product an operator intends to bring back; `archived_at` hides it from the
// admin list. Nothing is hard-deleted, because ledger rows name products by public id.

export const billCatalogueCategories = pgTable("bill_catalogue_categories", {
  id: serial("id").primaryKey(),
  /**
   * The stable key the platform uses, e.g. `cable`, `electricity`. Matches `CatalogueKind` in
   * billerCatalogue.ts and the `kind` parameter on `GET /api/bills/catalogue`. Never renamed;
   * `label` is the customer-facing string.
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
   * The identifier sent on the wire; never changed for presentation. `DSTV`, `GOTV`, `Startimes` are
   * pinned by the zod enum on `POST /api/cable/pay`, and the disco ids by `DISCO_ID_TUPLE` in
   * `@workspace/nigeria`. Use `display_name` for renames.
   */
  publicId: varchar("public_id", { length: 60 }).notNull(),
  /** What the customer reads. Safe to change. */
  displayName: text("display_name").notNull(),
  description: text("description"),
  /** Subtitle. DISCOs use it for coverage areas. */
  hint: text("hint"),
  /**
   * The label for the customer's account identifier, e.g. "Smartcard / IUC number", "Meter number".
   * Null falls back to the client's wording.
   */
  customerIdLabel: text("customer_id_label"),
  /**
   * True when the customer types the amount and there are no fixed packages (electricity). Stored,
   * not inferred from having no products, so "not configured yet" stays distinguishable.
   */
  amountIsUserEntered: boolean("amount_is_user_entered").default(false).notNull(),
  sortOrder: integer("sort_order").default(0).notNull(),
  isActive: boolean("is_active").default(true).notNull(),
  isFeatured: boolean("is_featured").default(false).notNull(),
  /** Merchandising extras not worth a column yet, e.g. badge text or a promo note. */
  metadata: jsonb("metadata"),
  archivedAt: timestamp("archived_at"),
  createdBy: varchar("created_by"),
  updatedBy: varchar("updated_by"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => [
  /*
   * One live biller per public id per category. Partial on `archived_at IS NULL` so an archived row,
   * which historic transactions may reference, can coexist with its replacement.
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
   * The slug sent on the wire as `planName`; must stay `slugifyPlanName(label)`-shaped. Ledger rows
   * carry it, `resolveCataloguePrice` matches on it, and clients build keys and testIDs from it.
   * Use `display_name` for renames.
   */
  publicId: varchar("public_id", { length: 120 }).notNull(),
  displayName: text("display_name").notNull(),
  description: text("description"),
  /**
   * PulsePay's retail price in naira, which the customer is charged whichever provider vends.
   * A provider's price is our cost and can differ widely (e.g. DStv Compact on 9PSB versus VTpass).
   * Null means not purchasable (`RETAIL_PRICE_UNSET`), never "use the provider's price".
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
 * How a PulsePay biller or product is addressed at a specific provider. Rows, so one product can be
 * vendable at several providers. Each row targets either a biller (electricity: `provider_biller_id`
 * only) or a product (a cable bouquet's vend code), enforced by a CHECK. No price is stored here;
 * the provider's cost comes from the provider.
 */
export const billCatalogueProviderMappings = pgTable("bill_catalogue_provider_mappings", {
  id: serial("id").primaryKey(),
  /** psb | vtpass | flutterwave. Text, per the no-pgEnum convention; constrained by CHECK. */
  provider: varchar("provider", { length: 30 }).notNull(),
  billerId: integer("biller_id").references(() => billCatalogueBillers.id, { onDelete: "cascade" }),
  productId: integer("product_id").references(() => billCatalogueProducts.id, { onDelete: "cascade" }),
  /** The provider's own biller identifier, e.g. 9PSB's `CW-DSTV`, VTpass's `dstv`. */
  providerBillerId: varchar("provider_biller_id", { length: 120 }),
  /** The provider's vend code for this package, e.g. 9PSB's `itemId`, VTpass's `variation_code`. */
  providerProductCode: varchar("provider_product_code", { length: 120 }),
  /**
   * Lower wins: the order providers are tried for this product, overriding the global chain.
   */
  priority: integer("priority").default(100).notNull(),
  isActive: boolean("is_active").default(true).notNull(),
  createdBy: varchar("created_by"),
  updatedBy: varchar("updated_by"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => [
  /*
   * Exactly one target: a biller or a product, never both or neither.
   */
  check(
    "bill_catalogue_mapping_one_target",
    sql`(biller_id IS NOT NULL AND product_id IS NULL) OR (biller_id IS NULL AND product_id IS NOT NULL)`,
  ),
  check("bill_catalogue_mapping_provider_known", sql`provider IN ('psb', 'vtpass', 'flutterwave')`),
  /*
   * One active mapping per (provider, target), so the vend code at debit time is unambiguous.
   * Partial on `is_active` so superseded mappings stay as history.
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



// Card reconciliation.
/**
 * A recorded disagreement about what a card holds. One OPEN row per card; repeat observations bump
 * `check_count` and `last_checked_at`. Only a human sets RESOLVED, never an automatic process.
 * See `cards/balanceDrift.ts`.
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
  // The three figures as observed, never adjusted to agree.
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
  /** `virtual_cards.status_synced_at` at detection: when the issuer was last believed. */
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
   * One OPEN incident per card, enforced by the database because overlapping sweeps can race.
   */
  uniqueIndex("card_balance_drift_open_idx").on(t.cardId).where(sql`status = 'OPEN'`),
  index("card_balance_drift_status_idx").on(t.status, t.severity),
]);

export type CardBalanceDrift = typeof cardBalanceDrift.$inferSelect;

/**
 * A wallet whose stored balance disagrees with the running-balance snapshots on its own ledger rows.
 * The wallet analogue of `cardBalanceDrift`. Rules in `wallet/balanceDrift.ts`, I/O in
 * `wallet/driftSweep.ts`. Detection only: nothing here writes a balance or moves money.
 */
export const walletBalanceDrift = pgTable("wallet_balance_drift", {
  id: serial("id").primaryKey(),
  walletId: integer("wallet_id").notNull(),
  userId: varchar("user_id").notNull(),
  currency: text("currency").notNull(),
  /** Every kind on the latest observation, comma-separated. See `WalletDriftKind`. */
  kinds: text("kinds").notNull(),
  severity: text("severity").notNull(),
  // The figures as observed, never adjusted to agree.
  storedBalance: numeric("stored_balance", { precision: 14, scale: 2 }).notNull(),
  /** Where the snapshot chain ends: the balance the ledger implies. */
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
   * One OPEN incident per wallet, enforced by the database because overlapping sweeps can race.
   */
  uniqueIndex("wallet_balance_drift_open_idx").on(t.walletId).where(sql`status = 'OPEN'`),
  index("wallet_balance_drift_status_idx").on(t.status, t.severity),
]);

export type WalletBalanceDrift = typeof walletBalanceDrift.$inferSelect;

/**
 * A discrepancy found by the double-entry journal's verification: trial balance, balance cache,
 * per-wallet agreement, negative customer positions, one-legged transfers and unpostable rows.
 * Findings only, never a correction, and only a human closes one. One OPEN incident per `kind`.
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
  // The figures as observed, never adjusted to agree.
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
   * One OPEN incident per kind, enforced by the database. The sweep runs on every app instance
   * with no leader election, so "check then insert" would duplicate rows.
   */
  uniqueIndex("ledger_verification_incident_open_idx").on(t.kind).where(sql`status = 'OPEN'`),
  index("ledger_verification_incident_status_idx").on(t.status, t.severity),
]);

export type LedgerVerificationIncident = typeof ledgerVerificationIncident.$inferSelect;

/**
 * A card funding whose outcome the issuer did not state at the time. A reconciliation queue, not a
 * second funding ledger; `card_transactions` remains the card's ledger. Mirrors `card_withdrawals`.
 * See `cards/fundingVerdict.ts` for the decision rules.
 */
export const cardFundingReconciliation = pgTable("card_funding_reconciliation", {
  id: serial("id").primaryKey(),
  cardId: text("card_id").notNull(),
  userId: varchar("user_id").notNull(),
  provider: text("provider"),
  /**
   * Which kind of unresolved issuer credit this is. CUSTOMER_FUNDING: the customer paid naira, so
   * verdicts notify them or return the naira. CARD_REFUND: an admin put a charge back onto the card;
   * no naira was paid and no customer notification applies. Recorded, not inferred from null columns.
   */
  operationKind: text("operation_kind").default("CUSTOMER_FUNDING").notNull(),
  /** Amount in the card's currency, as instructed to the issuer. */
  amount: numeric("amount", { precision: 14, scale: 4 }).notNull(),
  currency: text("currency").notNull(),
  /**
   * Naira debited from the wallet, which a refund would return. Null for card refunds, which have no
   * naira leg; never invent a figure.
   */
  amountNgn: numeric("amount_ngn", { precision: 14, scale: 2 }),
  /** The wallet debit this funding paid for, so a refund is linked, not inferred. */
  walletTransactionId: integer("wallet_transaction_id"),
  /**
   * The `card_transactions` row written alongside this one, so manual resolution does not match by
   * amount and time.
   */
  observationCardTransactionId: integer("observation_card_transaction_id"),
  /**
   * For a CARD_REFUND, the original charge that was claimed. The claim prevents a second refund, so
   * it must never be released because the issuer said the credit settled.
   */
  sourceCardTransactionId: integer("source_card_transaction_id"),
  /** The administrator who asked for it, so an operator-initiated row is not read as a customer's. */
  requestedBy: varchar("requested_by"),
  /**
   * FX spread earned but not yet booked to `platform_revenue`, because the credit's identity is
   * unproven. Kept so it can be booked at resolution.
   */
  pendingFxSpreadNgn: numeric("pending_fx_spread_ngn", { precision: 14, scale: 2 }),
  /**
   * The issuer's identifiers, when sent. They make verification deterministic rather than a match on
   * amount and time; see `fundSettlement.ts`.
   */
  providerTransactionId: text("provider_transaction_id"),
  providerReference: text("provider_reference"),
  /** The issuer's own words at the time of the call. */
  providerStatusAtCall: text("provider_status_at_call"),
  reasonAtCall: text("reason_at_call"),
  /**
   * PENDING: awaiting verification (sweepable). NEEDS_REVIEW: outlived its SLA, a human decides and
   * the sweep keeps asking (sweepable). SETTLED_SUCCESS: issuer confirmed. REFUND_REQUIRED: provably
   * did not happen, awaiting an approved refund. MANUAL_REVIEW: never sweepable. RESOLVED: closed by a human.
   * Every CARD_REFUND row starts in MANUAL_REVIEW, outside every sweep's status list, so an older
   * release still running during a rolling deploy cannot apply a customer-funding verdict to it.
   * See docs/releasing.md §4a for closing one.
   */
  status: text("status").default("PENDING").notNull(),
  /** The last verdict the provider gave. See `ProviderFundingVerdict`. */
  providerVerdict: text("provider_verdict"),
  verdictReason: text("verdict_reason"),
  attempts: integer("attempts").default(0).notNull(),
  nextAttemptAt: timestamp("next_attempt_at").defaultNow().notNull(),
  lastCheckedAt: timestamp("last_checked_at"),
  lastError: text("last_error"),
  /** Set once, when the SLA is first breached, so alerting does not repeat. */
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
   * Due rows, oldest first. Partial on the non-terminal states so the index stays small.
   */
  index("card_funding_recon_due_idx")
    .on(t.nextAttemptAt)
    .where(sql`status IN ('PENDING', 'NEEDS_REVIEW')`),
  index("card_funding_recon_card_idx").on(t.cardId, t.status),
  /*
   * One row per issuer transaction id, so a redelivery cannot create a second claim on the same money.
   */
  uniqueIndex("card_funding_recon_provider_txn_idx")
    .on(t.providerTransactionId)
    .where(sql`provider_transaction_id IS NOT NULL`),
]);

export type CardFundingReconciliation = typeof cardFundingReconciliation.$inferSelect;


/**
 * Approved, ledger-derived reversals of card movement the issuer never took part in. The amount is
 * derived and frozen before review, approval is recorded separately from execution, and it cannot
 * run twice: `incident_ref` is unique, and execution claims the row with
 * `SET status='EXECUTING' WHERE status='APPROVED'` (see `cards/ledgerReversal.ts`). Both independent
 * derivations are stored; execution re-derives them and refuses if they diverge.
 */
export const cardLedgerReversals = pgTable("card_ledger_reversals", {
  id: serial("id").primaryKey(),
  cardId: text("card_id").notNull(),
  userId: varchar("user_id").notNull(),
  /** The wallet that receives the credit. Null blocks execution rather than guessing. */
  walletId: integer("wallet_id"),
  currency: text("currency").notNull(),
  /**
   * The unique idempotency key naming the incident, e.g.
   * `ngn-unbacked-2026-09-09:card_nHfPo6M13UmSuaT7hR8f`.
   */
  incidentRef: text("incident_ref").notNull(),
  reason: text("reason").notNull(),
  /** The ceiling, derived from the ledger at proposal time. */
  refundableAmount: numeric("refundable_amount", { precision: 14, scale: 2 }).notNull(),
  /** What will actually be credited. Never allowed to exceed `refundable_amount`. */
  amount: numeric("amount", { precision: 14, scale: 2 }).notNull(),
  // The two independent derivations, kept as evidence.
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
  /** Why it cannot proceed: the two ledgers disagree, or nothing is refundable. */
  blockedReason: text("blocked_reason"),
  proposedBy: varchar("proposed_by"),
  proposedAt: timestamp("proposed_at").defaultNow().notNull(),
  approvedBy: varchar("approved_by"),
  approvedAt: timestamp("approved_at"),
  rejectedBy: varchar("rejected_by"),
  rejectedAt: timestamp("rejected_at"),
  executedBy: varchar("executed_by"),
  executedAt: timestamp("executed_at"),
  /** The wallet credit this produced. */
  walletTransactionId: integer("wallet_transaction_id"),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => [
  uniqueIndex("card_ledger_reversals_incident_ref_key").on(t.incidentRef),
  index("card_ledger_reversals_status_idx").on(t.status),
  index("card_ledger_reversals_card_idx").on(t.cardId),
]);

export type CardLedgerReversal = typeof cardLedgerReversals.$inferSelect;


// Files a customer attached to their own report. Unlike `support_ticket_attachments` (inbound email
// metadata held by the provider), these bytes are PulsePay's: stored through StorageService under
// `support-attachments/<user>/` and served only to the ticket's owner or to staff.
// Images and PDFs only, content-sniffed, 5 MB each, five per ticket.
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

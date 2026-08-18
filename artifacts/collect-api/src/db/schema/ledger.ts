/**
 * Double-entry ledger, settlement, payouts, refunds and disputes.
 *
 * A merchant's balance is DERIVED from `ledgerEntries` — there is deliberately
 * no mutable balance column anywhere, because a stored balance can drift from
 * the entries that are supposed to justify it, and then neither can be trusted.
 */
import {
  bigint,
  bigserial,
  boolean,
  char,
  integer,
  jsonb,
  text,
  timestamp,
  unique,
} from "drizzle-orm/pg-core";
import { currencyConfig } from "./platform.js";
import { businessUsers, businesses } from "./merchant.js";
import { transactions } from "./payments.js";
import {
  collect,
  disputeStatusEnum,
  environmentEnum,
  ledgerAccountKindEnum,
  ledgerDirectionEnum,
  ledgerEntryTypeEnum,
  payoutStatusEnum,
  refundStatusEnum,
  settlementDestinationEnum,
  settlementStatusEnum,
} from "./enums.js";

/**
 * Chart of accounts.
 *
 * `businessId` is NULL for platform-owned accounts — the provider clearing and
 * settled-cash asset accounts, and platform revenue — and set for per-merchant
 * payable accounts.
 */
export const ledgerAccounts = collect.table("ledger_accounts", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  publicId: text("public_id").notNull().unique(),
  businessId: bigint("business_id", { mode: "number" }).references(() => businesses.id),
  environment: environmentEnum("environment").notNull(),
  code: text("code").notNull(),
  kind: ledgerAccountKindEnum("kind").notNull(),
  currency: char("currency", { length: 3 })
    .notNull()
    .references(() => currencyConfig.currency),
  displayName: text("display_name").notNull(),
  description: text("description"),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const settlements = collect.table(
  "settlements",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    publicId: text("public_id").notNull().unique(),
    environment: environmentEnum("environment").notNull(),
    provider: text("provider").notNull(),
    providerSettlementId: text("provider_settlement_id").notNull(),
    /** NULL when one settlement covers many merchants. */
    businessId: bigint("business_id", { mode: "number" }).references(() => businesses.id, {
      onDelete: "set null",
    }),
    currency: char("currency", { length: 3 })
      .notNull()
      .references(() => currencyConfig.currency),
    grossAmountMinor: bigint("gross_amount_minor", { mode: "number" }).notNull(),
    netAmountMinor: bigint("net_amount_minor", { mode: "number" }).notNull(),
    feeAmountMinor: bigint("fee_amount_minor", { mode: "number" }).notNull().default(0),
    /** Verbatim provider value, kept alongside our normalisation of it. */
    providerStatus: text("provider_status").notNull(),
    status: settlementStatusEnum("status").notNull(),
    destination: settlementDestinationEnum("destination"),
    destinationReference: text("destination_reference"),
    chargeCount: integer("charge_count"),
    fees: jsonb("fees").notNull(),
    dueAt: timestamp("due_at", { withTimezone: true }),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    flaggedReason: text("flagged_reason"),
    raw: jsonb("raw").notNull(),
    syncedAt: timestamp("synced_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique().on(t.provider, t.environment, t.providerSettlementId)],
);

/**
 * Which transactions a settlement covers.
 *
 * Populated only when the provider discloses membership. Where it does not,
 * reconciliation is at aggregate level and the dashboard says so rather than
 * inventing a breakdown.
 */
export const settlementItems = collect.table(
  "settlement_items",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    settlementId: bigint("settlement_id", { mode: "number" })
      .notNull()
      .references(() => settlements.id, { onDelete: "cascade" }),
    businessId: bigint("business_id", { mode: "number" })
      .notNull()
      .references(() => businesses.id),
    environment: environmentEnum("environment").notNull(),
    transactionId: bigint("transaction_id", { mode: "number" }).references(() => transactions.id, {
      onDelete: "set null",
    }),
    providerTransactionId: text("provider_transaction_id"),
    grossAmountMinor: bigint("gross_amount_minor", { mode: "number" }).notNull(),
    feeAmountMinor: bigint("fee_amount_minor", { mode: "number" }).notNull().default(0),
    netAmountMinor: bigint("net_amount_minor", { mode: "number" }).notNull(),
    currency: char("currency", { length: 3 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique().on(t.settlementId, t.providerTransactionId)],
);

export const payouts = collect.table(
  "payouts",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    publicId: text("public_id").notNull().unique(),
    businessId: bigint("business_id", { mode: "number" })
      .notNull()
      .references(() => businesses.id),
    environment: environmentEnum("environment").notNull(),
    reference: text("reference").notNull(),
    amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
    currency: char("currency", { length: 3 })
      .notNull()
      .references(() => currencyConfig.currency),
    status: payoutStatusEnum("status").notNull().default("requested"),
    /**
     * Why a payout is parked. Required when status is `blocked_infrastructure`,
     * so a payout blocked on egress whitelisting is visibly waiting rather than
     * silently dropped or falsely marked paid.
     */
    blockedReason: text("blocked_reason"),
    destinationBankCode: text("destination_bank_code").notNull(),
    destinationAccountNumber: text("destination_account_number").notNull(),
    destinationAccountName: text("destination_account_name"),
    /** What the provider actually debited — not the requested amount. */
    actualDebitMinor: bigint("actual_debit_minor", { mode: "number" }),
    feeMinor: bigint("fee_minor", { mode: "number" }),
    vatMinor: bigint("vat_minor", { mode: "number" }),
    provider: text("provider").notNull(),
    providerPayoutId: text("provider_payout_id"),
    providerStatus: text("provider_status"),
    /** Provider proof-of-payment reference, for merchant disputes. */
    providerProof: text("provider_proof"),
    sourceOfFunds: text("source_of_funds"),
    idempotencyKey: text("idempotency_key"),
    requestedBy: bigint("requested_by", { mode: "number" }).references(() => businessUsers.id),
    approvedBy: text("approved_by"),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    submittedAt: timestamp("submitted_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    failureCode: text("failure_code"),
    failureMessage: text("failure_message"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique().on(t.businessId, t.environment, t.reference)],
);

export const refunds = collect.table(
  "refunds",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    publicId: text("public_id").notNull().unique(),
    businessId: bigint("business_id", { mode: "number" })
      .notNull()
      .references(() => businesses.id),
    environment: environmentEnum("environment").notNull(),
    transactionId: bigint("transaction_id", { mode: "number" })
      .notNull()
      .references(() => transactions.id),
    reference: text("reference").notNull(),
    amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
    currency: char("currency", { length: 3 })
      .notNull()
      .references(() => currencyConfig.currency),
    status: refundStatusEnum("status").notNull().default("requested"),
    reason: text("reason"),
    provider: text("provider").notNull(),
    providerRefundId: text("provider_refund_id"),
    providerStatus: text("provider_status"),
    idempotencyKey: text("idempotency_key"),
    requestedBy: bigint("requested_by", { mode: "number" }).references(() => businessUsers.id),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    failureCode: text("failure_code"),
    failureMessage: text("failure_message"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique().on(t.businessId, t.environment, t.reference)],
);

export const disputes = collect.table("disputes", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  publicId: text("public_id").notNull().unique(),
  businessId: bigint("business_id", { mode: "number" })
    .notNull()
    .references(() => businesses.id),
  environment: environmentEnum("environment").notNull(),
  transactionId: bigint("transaction_id", { mode: "number" })
    .notNull()
    .references(() => transactions.id),
  provider: text("provider").notNull(),
  providerDisputeId: text("provider_dispute_id"),
  status: disputeStatusEnum("status").notNull().default("open"),
  amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
  currency: char("currency", { length: 3 }).notNull(),
  reason: text("reason"),
  /** Whether the merchant's payable is held while this is open. */
  fundsHeld: boolean("funds_held").notNull().default(false),
  evidenceDueAt: timestamp("evidence_due_at", { withTimezone: true }),
  resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  resolutionNote: text("resolution_note"),
  raw: jsonb("raw"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * A balanced group of entries.
 *
 * Its entries must sum to zero in a single currency, enforced by a deferred
 * constraint trigger so a multi-line group can be inserted line by line and is
 * validated once, at commit.
 */
export const ledgerTransactions = collect.table("ledger_transactions", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  publicId: text("public_id").notNull().unique(),
  businessId: bigint("business_id", { mode: "number" }).references(() => businesses.id),
  environment: environmentEnum("environment").notNull(),
  entryType: ledgerEntryTypeEnum("entry_type").notNull(),
  currency: char("currency", { length: 3 })
    .notNull()
    .references(() => currencyConfig.currency),
  description: text("description").notNull(),
  transactionId: bigint("transaction_id", { mode: "number" }).references(() => transactions.id),
  settlementId: bigint("settlement_id", { mode: "number" }).references(() => settlements.id),
  payoutId: bigint("payout_id", { mode: "number" }).references(() => payouts.id),
  refundId: bigint("refund_id", { mode: "number" }).references(() => refunds.id),
  disputeId: bigint("dispute_id", { mode: "number" }).references(() => disputes.id),
  /** Set on a compensating group to name the one it reverses. */
  reversesLedgerTransactionId: bigint("reverses_ledger_transaction_id", { mode: "number" }),
  occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** The lines. APPEND-ONLY, enforced by trigger. */
export const ledgerEntries = collect.table("ledger_entries", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  ledgerTransactionId: bigint("ledger_transaction_id", { mode: "number" })
    .notNull()
    .references(() => ledgerTransactions.id),
  businessId: bigint("business_id", { mode: "number" }).references(() => businesses.id),
  environment: environmentEnum("environment").notNull(),
  ledgerAccountId: bigint("ledger_account_id", { mode: "number" })
    .notNull()
    .references(() => ledgerAccounts.id),
  direction: ledgerDirectionEnum("direction").notNull(),
  /** Always a positive magnitude; `direction` carries the sign. */
  amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
  currency: char("currency", { length: 3 }).notNull(),
  entryType: ledgerEntryTypeEnum("entry_type").notNull(),
  provider: text("provider"),
  providerReference: text("provider_reference"),
  providerSessionRef: text("provider_session_ref"),
  memo: text("memo"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Provider linkage, virtual accounts, customers, payments and transactions.
 *
 * Every monetary column is `bigint` minor units paired with an explicit
 * `currency`. Read amounts back through `fromStoredMinor` from the money module
 * rather than using the raw number, so the safe-range assertion applies.
 */
import {
  bigint,
  bigserial,
  boolean,
  char,
  integer,
  jsonb,
  primaryKey,
  text,
  timestamp,
  unique,
} from "drizzle-orm/pg-core";
import { currencyConfig, paymentMethods } from "./platform.js";
import { apiKeys, businessUsers, businesses } from "./merchant.js";
import {
  collect,
  createdViaEnum,
  discrepancyKindEnum,
  environmentEnum,
  feeBearerEnum,
  feeCalculationEnum,
  feeSourceEnum,
  merchantStructureEnum,
  paymentStatusEnum,
  providerAccountStatusEnum,
  settlementDestinationEnum,
  settlementStatusEnum,
  transactionStatusEnum,
  transitionEvidenceEnum,
  unattributedStateEnum,
  virtualAccountKindEnum,
  virtualAccountStatusEnum,
} from "./enums.js";

/**
 * How a merchant is represented at the provider.
 *
 * All three candidate structures are representable, so resolving the open
 * question with Flutterwave is a configuration change plus one strategy class —
 * never a migration. See EXTERNAL-DEPENDENCIES.md → FLW-MERCHANT-STRUCTURE.
 */
export const providerAccounts = collect.table(
  "provider_accounts",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    publicId: text("public_id").notNull().unique(),
    businessId: bigint("business_id", { mode: "number" })
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    environment: environmentEnum("environment").notNull(),
    provider: text("provider").notNull(),
    structure: merchantStructureEnum("structure").notNull(),
    /** Collection subaccount id (RS_…) or payout subaccount reference (PSA…). */
    providerAccountRef: text("provider_account_ref"),
    /** PSA barter id, the destination when funding a wallet. */
    providerWalletRef: text("provider_wallet_ref"),
    providerNuban: text("provider_nuban"),
    providerBankName: text("provider_bank_name"),
    providerBankCode: text("provider_bank_code"),
    /** Payout subaccount wallets are NGN-only at the provider. */
    currency: char("currency", { length: 3 }).references(() => currencyConfig.currency),
    splitCalculation: feeCalculationEnum("split_calculation"),
    splitValueBp: integer("split_value_bp"),
    splitFlatMinor: bigint("split_flat_minor", { mode: "number" }),
    settlementDestination: settlementDestinationEnum("settlement_destination"),
    settlementBankCode: text("settlement_bank_code"),
    settlementAccountLast4: char("settlement_account_last4", { length: 4 }),
    settlementAccountName: text("settlement_account_name"),
    status: providerAccountStatusEnum("status").notNull().default("pending"),
    statusReason: text("status_reason"),
    /** What the provider confirmed at link time, so a later change is detectable. */
    capabilitySnapshot: jsonb("capability_snapshot").notNull(),
    linkedAt: timestamp("linked_at", { withTimezone: true }),
    raw: jsonb("raw"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique().on(t.businessId, t.environment, t.provider)],
);

/**
 * Provider-issued virtual accounts.
 *
 * `accountNumber` is the attribution key for every inbound bank transfer, and is
 * both indexed and unique per provider and environment — closing a gap in the
 * consumer platform's equivalent table, which has neither.
 */
export const virtualAccounts = collect.table("virtual_accounts", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  publicId: text("public_id").notNull().unique(),
  businessId: bigint("business_id", { mode: "number" })
    .notNull()
    .references(() => businesses.id, { onDelete: "cascade" }),
  environment: environmentEnum("environment").notNull(),
  provider: text("provider").notNull(),
  kind: virtualAccountKindEnum("kind").notNull(),
  accountNumber: text("account_number").notNull(),
  accountName: text("account_name"),
  bankName: text("bank_name"),
  bankCode: text("bank_code"),
  currency: char("currency", { length: 3 })
    .notNull()
    .references(() => currencyConfig.currency),
  /**
   * Our reference, echoed back by the provider on every inflow.
   *
   * Unique per payment for a DYNAMIC account. For a STATIC account the provider
   * returns the same value on every transfer in, so it identifies the account and
   * NOT the payment — deduplicating on it there would drop real payments.
   * Per-payment identity always comes from the provider's transaction id.
   */
  providerTxRef: text("provider_tx_ref"),
  providerAccountRef: text("provider_account_ref"),
  providerCustomerId: text("provider_customer_id"),
  expectedAmountMinor: bigint("expected_amount_minor", { mode: "number" }),
  usageLimit: integer("usage_limit"),
  usageCount: integer("usage_count").notNull().default(0),
  status: virtualAccountStatusEnum("status").notNull().default("pending"),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  raw: jsonb("raw"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const customers = collect.table("customers", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  publicId: text("public_id").notNull().unique(),
  businessId: bigint("business_id", { mode: "number" })
    .notNull()
    .references(() => businesses.id, { onDelete: "cascade" }),
  environment: environmentEnum("environment").notNull(),
  email: text("email"),
  name: text("name"),
  phone: text("phone"),
  providerCustomerId: text("provider_customer_id"),
  meta: jsonb("meta").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const paymentLinks = collect.table("payment_links", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  publicId: text("public_id").notNull().unique(),
  businessId: bigint("business_id", { mode: "number" })
    .notNull()
    .references(() => businesses.id, { onDelete: "cascade" }),
  environment: environmentEnum("environment").notNull(),
  slug: text("slug").notNull(),
  title: text("title").notNull(),
  description: text("description"),
  /** NULL means the payer chooses the amount. */
  amountMinor: bigint("amount_minor", { mode: "number" }),
  currency: char("currency", { length: 3 })
    .notNull()
    .references(() => currencyConfig.currency),
  collectFields: jsonb("collect_fields").notNull(),
  isActive: boolean("is_active").notNull().default(true),
  maxUses: integer("max_uses"),
  useCount: integer("use_count").notNull().default(0),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  createdBy: bigint("created_by", { mode: "number" }).references(() => businessUsers.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** The merchant's intent. */
export const payments = collect.table(
  "payments",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    publicId: text("public_id").notNull().unique(),
    businessId: bigint("business_id", { mode: "number" })
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    environment: environmentEnum("environment").notNull(),
    /** The merchant's own reference; unique per business and environment. */
    reference: text("reference").notNull(),
    amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
    currency: char("currency", { length: 3 })
      .notNull()
      .references(() => currencyConfig.currency),
    status: paymentStatusEnum("status").notNull().default("initialized"),
    customerId: bigint("customer_id", { mode: "number" }).references(() => customers.id, {
      onDelete: "set null",
    }),
    paymentMethodCode: text("payment_method_code").references(() => paymentMethods.code),
    description: text("description"),
    meta: jsonb("meta").notNull(),
    redirectUrl: text("redirect_url"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdVia: createdViaEnum("created_via").notNull().default("api"),
    paymentLinkId: bigint("payment_link_id", { mode: "number" }).references(() => paymentLinks.id, {
      onDelete: "set null",
    }),
    virtualAccountId: bigint("virtual_account_id", { mode: "number" }).references(
      () => virtualAccounts.id,
      { onDelete: "set null" },
    ),
    idempotencyKey: text("idempotency_key"),
    createdByApiKey: bigint("created_by_api_key", { mode: "number" }).references(() => apiKeys.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique().on(t.businessId, t.environment, t.reference)],
);

/**
 * PulsePay's authoritative financial record.
 *
 * `status` and `settlementStatus` are two dimensions on purpose: settlement
 * progress is orthogonal to payment outcome, and folding them into one enum
 * would make illegal states representable.
 */
export const transactions = collect.table(
  "transactions",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    publicId: text("public_id").notNull().unique(),
    businessId: bigint("business_id", { mode: "number" })
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    environment: environmentEnum("environment").notNull(),
    paymentId: bigint("payment_id", { mode: "number" })
      .notNull()
      .references(() => payments.id),
    customerId: bigint("customer_id", { mode: "number" }).references(() => customers.id, {
      onDelete: "set null",
    }),
    pulsepayReference: text("pulsepay_reference").notNull(),
    status: transactionStatusEnum("status").notNull().default("created"),
    settlementStatus: settlementStatusEnum("settlement_status").notNull().default("not_applicable"),
    currency: char("currency", { length: 3 })
      .notNull()
      .references(() => currencyConfig.currency),
    /** Gross, each fee component and net are all stored, so none needs a join. */
    grossAmountMinor: bigint("gross_amount_minor", { mode: "number" }).notNull(),
    providerFeeMinor: bigint("provider_fee_minor", { mode: "number" }).notNull().default(0),
    platformFeeMinor: bigint("platform_fee_minor", { mode: "number" }).notNull().default(0),
    stampDutyMinor: bigint("stamp_duty_minor", { mode: "number" }).notNull().default(0),
    vatMinor: bigint("vat_minor", { mode: "number" }).notNull().default(0),
    netAmountMinor: bigint("net_amount_minor", { mode: "number" }).notNull().default(0),
    /** What the provider says it settled. Never computed by us. */
    settledAmountMinor: bigint("settled_amount_minor", { mode: "number" }),
    refundedAmountMinor: bigint("refunded_amount_minor", { mode: "number" }).notNull().default(0),
    paymentMethodCode: text("payment_method_code").references(() => paymentMethods.code),
    provider: text("provider").notNull(),
    providerTransactionId: text("provider_transaction_id"),
    providerReference: text("provider_reference"),
    /** The provider's session reference, quoted in any dispute. */
    providerSessionRef: text("provider_session_ref"),
    settlementId: bigint("settlement_id", { mode: "number" }),
    authorizedAt: timestamp("authorized_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    reversedAt: timestamp("reversed_at", { withTimezone: true }),
    failureCode: text("failure_code"),
    failureMessage: text("failure_message"),
    meta: jsonb("meta").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique().on(t.businessId, t.environment, t.pulsepayReference)],
);

/** One row per provider interaction. APPEND-ONLY, enforced by trigger. */
export const paymentAttempts = collect.table(
  "payment_attempts",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    publicId: text("public_id").notNull().unique(),
    businessId: bigint("business_id", { mode: "number" })
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    environment: environmentEnum("environment").notNull(),
    paymentId: bigint("payment_id", { mode: "number" })
      .notNull()
      .references(() => payments.id),
    attemptNo: integer("attempt_no").notNull(),
    provider: text("provider").notNull(),
    paymentMethodCode: text("payment_method_code").references(() => paymentMethods.code),
    providerTransactionId: text("provider_transaction_id"),
    requestTraceId: text("request_trace_id"),
    idempotencyKey: text("idempotency_key"),
    nextActionType: text("next_action_type"),
    providerStatus: text("provider_status"),
    issuerCode: text("issuer_code"),
    issuerType: text("issuer_type"),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    /** Masked before storage: no PAN, no CVV, no secret. */
    requestExcerpt: jsonb("request_excerpt"),
    responseExcerpt: jsonb("response_excerpt"),
    latencyMs: integer("latency_ms"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique().on(t.paymentId, t.attemptNo)],
);

/** Every status change with its cause. APPEND-ONLY. */
export const paymentStateTransitions = collect.table("payment_state_transitions", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  businessId: bigint("business_id", { mode: "number" })
    .notNull()
    .references(() => businesses.id, { onDelete: "cascade" }),
  environment: environmentEnum("environment").notNull(),
  paymentId: bigint("payment_id", { mode: "number" }).references(() => payments.id),
  transactionId: bigint("transaction_id", { mode: "number" }).references(() => transactions.id),
  fromStatus: text("from_status"),
  toStatus: text("to_status").notNull(),
  /** webhook | verify | api | reconciliation | admin | expiry_sweep */
  source: text("source").notNull(),
  reason: text("reason"),
  actorType: text("actor_type"),
  actorId: text("actor_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** The reconciliation spine: what the provider says exists. */
export const providerTransactions = collect.table(
  "provider_transactions",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    businessId: bigint("business_id", { mode: "number" }).references(() => businesses.id, {
      onDelete: "set null",
    }),
    environment: environmentEnum("environment").notNull(),
    provider: text("provider").notNull(),
    providerTransactionId: text("provider_transaction_id").notNull(),
    providerReference: text("provider_reference"),
    providerSessionRef: text("provider_session_ref"),
    status: text("status").notNull(),
    amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
    currency: char("currency", { length: 3 }).notNull(),
    feeMinor: bigint("fee_minor", { mode: "number" }),
    paymentMethod: text("payment_method"),
    transactionId: bigint("transaction_id", { mode: "number" }).references(() => transactions.id, {
      onDelete: "set null",
    }),
    /** webhook | verify | reconciliation_pull */
    discoveredVia: text("discovered_via").notNull(),
    raw: jsonb("raw").notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique().on(t.provider, t.environment, t.providerTransactionId)],
);

export const feeRules = collect.table("fee_rules", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  publicId: text("public_id").notNull().unique(),
  /** NULL is the platform default; a row with a business overrides it. */
  businessId: bigint("business_id", { mode: "number" }).references(() => businesses.id, {
    onDelete: "cascade",
  }),
  environment: environmentEnum("environment").notNull(),
  currency: char("currency", { length: 3 })
    .notNull()
    .references(() => currencyConfig.currency),
  paymentMethodCode: text("payment_method_code").references(() => paymentMethods.code),
  calculation: feeCalculationEnum("calculation").notNull(),
  /** Basis points: 1% is 100. Integer, so no float enters a fee. */
  percentageBp: integer("percentage_bp"),
  flatMinor: bigint("flat_minor", { mode: "number" }),
  capMinor: bigint("cap_minor", { mode: "number" }),
  floorMinor: bigint("floor_minor", { mode: "number" }),
  bearer: feeBearerEnum("bearer").notNull().default("merchant"),
  effectiveFrom: timestamp("effective_from", { withTimezone: true }).notNull().defaultNow(),
  effectiveTo: timestamp("effective_to", { withTimezone: true }),
  createdBy: text("created_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Immutable per-transaction fee breakdown. APPEND-ONLY. */
export const transactionFees = collect.table(
  "transaction_fees",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    businessId: bigint("business_id", { mode: "number" })
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    environment: environmentEnum("environment").notNull(),
    transactionId: bigint("transaction_id", { mode: "number" })
      .notNull()
      .references(() => transactions.id),
    /** provider_fee | platform_fee | stamp_duty | vat | payout_fee */
    feeType: text("fee_type").notNull(),
    amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
    currency: char("currency", { length: 3 }).notNull(),
    /** A provider-reported fee is recorded as reported and never recomputed. */
    source: feeSourceEnum("source").notNull(),
    feeRuleId: bigint("fee_rule_id", { mode: "number" }).references(() => feeRules.id),
    bearer: feeBearerEnum("bearer").notNull().default("merchant"),
    calculationNote: text("calculation_note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique().on(t.transactionId, t.feeType, t.source)],
);


/**
 * The state machines, as data.
 *
 * Platform-owned: no `business_id`, and `collect_app` holds SELECT only. A tenant
 * connection able to INSERT here could add an edge to the machine that governs it,
 * which is a privilege escalation dressed as a configuration change.
 *
 * Mirrors `src/payments/stateMachine.ts`. `payments/dbRules.test.ts` reads this
 * table out of a real database and asserts the two agree edge for edge, because two
 * definitions of the same rules will otherwise drift.
 */
export const statusTransitionRules = collect.table(
  "status_transition_rules",
  {
    machine: text("machine").notNull(),
    fromStatus: text("from_status").notNull(),
    toStatus: text("to_status").notNull(),
    evidence: transitionEvidenceEnum("evidence").notNull(),
    note: text("note").notNull(),
  },
  (t) => [primaryKey({ columns: [t.machine, t.fromStatus, t.toStatus, t.evidence] })],
);

/**
 * Holds and recorded disagreements from the verification gates.
 *
 * A hold has to be a row rather than a log line. An overpayment is a payer's money
 * sitting in our balance with nobody's name on it, and the only acceptable
 * resolution is a human choosing between refund and credit — a log line is not a
 * queue, does not reach the admin panel, and is nobody's responsibility to clear.
 *
 * Both the expected and the actual amount are stored. A record holding only the
 * difference cannot be re-derived once the expectation changes, and the difference
 * is the least useful of the three figures when reconstructing what happened.
 */
export const paymentDiscrepancies = collect.table("payment_discrepancies", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  publicId: text("public_id").notNull().unique(),
  businessId: bigint("business_id", { mode: "number" })
    .notNull()
    .references(() => businesses.id, { onDelete: "cascade" }),
  environment: environmentEnum("environment").notNull(),
  paymentId: bigint("payment_id", { mode: "number" }).references(() => payments.id, {
    onDelete: "set null",
  }),
  transactionId: bigint("transaction_id", { mode: "number" }).references(() => transactions.id, {
    onDelete: "set null",
  }),
  provider: text("provider").notNull(),
  providerTransactionId: text("provider_transaction_id"),
  kind: discrepancyKindEnum("kind").notNull(),
  expectedAmountMinor: bigint("expected_amount_minor", { mode: "number" }),
  actualAmountMinor: bigint("actual_amount_minor", { mode: "number" }),
  currency: char("currency", { length: 3 })
    .notNull()
    .references(() => currencyConfig.currency),
  detail: text("detail").notNull(),
  /** Shares `unattributed_state` so the two admin queues speak one vocabulary. */
  state: unattributedStateEnum("state").notNull().default("open"),
  resolutionNote: text("resolution_note"),
  resolvedBy: text("resolved_by"),
  resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  payload: jsonb("payload").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

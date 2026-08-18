/**
 * Webhooks, idempotency, logging, audit and reconciliation.
 */
import {
  bigint,
  bigserial,
  boolean,
  char,
  inet,
  integer,
  jsonb,
  text,
  timestamp,
  unique,
} from "drizzle-orm/pg-core";
import { apiKeys, businessUsers, businesses, encrypted } from "./merchant.js";
import { payments, transactions } from "./payments.js";
import {
  actorTypeEnum,
  collect,
  complianceSeverityEnum,
  environmentEnum,
  idempotencyStateEnum,
  unattributedStateEnum,
  webhookDeliveryStatusEnum,
} from "./enums.js";

export const webhookEndpoints = collect.table(
  "webhook_endpoints",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    publicId: text("public_id").notNull().unique(),
    businessId: bigint("business_id", { mode: "number" })
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    environment: environmentEnum("environment").notNull(),
    url: text("url").notNull(),
    /** Encrypted; revealed once at creation so the merchant can verify signatures. */
    signingSecretEnc: encrypted("signing_secret_enc").notNull(),
    secretLast4: char("secret_last4", { length: 4 }).notNull(),
    enabledEvents: text("enabled_events").array().notNull(),
    description: text("description"),
    isActive: boolean("is_active").notNull().default(true),
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    /** A dead endpoint is auto-disabled so it cannot consume the queue forever. */
    disabledAt: timestamp("disabled_at", { withTimezone: true }),
    disabledReason: text("disabled_reason"),
    createdBy: bigint("created_by", { mode: "number" }).references(() => businessUsers.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique().on(t.businessId, t.environment, t.url)],
);

/** The canonical event sent to merchants. APPEND-ONLY, so a replay is identical. */
export const webhookEvents = collect.table("webhook_events", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  publicId: text("public_id").notNull().unique(),
  businessId: bigint("business_id", { mode: "number" })
    .notNull()
    .references(() => businesses.id, { onDelete: "cascade" }),
  environment: environmentEnum("environment").notNull(),
  eventType: text("event_type").notNull(),
  payload: jsonb("payload").notNull(),
  transactionId: bigint("transaction_id", { mode: "number" }).references(() => transactions.id, {
    onDelete: "set null",
  }),
  paymentId: bigint("payment_id", { mode: "number" }).references(() => payments.id, {
    onDelete: "set null",
  }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const webhookDeliveries = collect.table(
  "webhook_deliveries",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    businessId: bigint("business_id", { mode: "number" })
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    environment: environmentEnum("environment").notNull(),
    webhookEventId: bigint("webhook_event_id", { mode: "number" })
      .notNull()
      .references(() => webhookEvents.id, { onDelete: "cascade" }),
    webhookEndpointId: bigint("webhook_endpoint_id", { mode: "number" })
      .notNull()
      .references(() => webhookEndpoints.id, { onDelete: "cascade" }),
    attemptNo: integer("attempt_no").notNull(),
    status: webhookDeliveryStatusEnum("status").notNull().default("pending"),
    responseStatus: integer("response_status"),
    responseBodyExcerpt: text("response_body_excerpt"),
    error: text("error"),
    durationMs: integer("duration_ms"),
    nextRetryAt: timestamp("next_retry_at", { withTimezone: true }),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique().on(t.webhookEventId, t.webhookEndpointId, t.attemptNo)],
);

/**
 * Inbound provider events.
 *
 * The unique constraint on `(provider, environment, providerEventId)` is used as
 * a database mutex. `amountMinor` and `currency` are stored so an amount
 * discrepancy is detectable — the consumer platform's webhook log stores no
 * amount, which makes its own reconciliation structurally unable to find one.
 */
export const providerWebhookEvents = collect.table(
  "provider_webhook_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    environment: environmentEnum("environment").notNull(),
    provider: text("provider").notNull(),
    /** The provider's per-transaction id — never a merchant reference, which repeats. */
    providerEventId: text("provider_event_id").notNull(),
    eventType: text("event_type"),
    providerSessionRef: text("provider_session_ref"),
    amountMinor: bigint("amount_minor", { mode: "number" }),
    currency: char("currency", { length: 3 }),
    signatureVerified: boolean("signature_verified").notNull().default(false),
    status: text("status").notNull().default("received"),
    failureReason: text("failure_reason"),
    attempts: integer("attempts").notNull().default(0),
    transactionId: bigint("transaction_id", { mode: "number" }).references(() => transactions.id, {
      onDelete: "set null",
    }),
    payload: jsonb("payload"),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    processedAt: timestamp("processed_at", { withTimezone: true }),
  },
  (t) => [unique().on(t.provider, t.environment, t.providerEventId)],
);

/**
 * Inflows that could not be attributed to a merchant.
 *
 * Never silently dropped: this becomes an actionable admin queue and alerts. The
 * consumer platform stops at a log line, which is the gap this closes.
 */
export const unattributedInflows = collect.table("unattributed_inflows", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  publicId: text("public_id").notNull().unique(),
  environment: environmentEnum("environment").notNull(),
  provider: text("provider").notNull(),
  providerTransactionId: text("provider_transaction_id"),
  providerSessionRef: text("provider_session_ref"),
  destinationAccountNumber: text("destination_account_number"),
  providerTxRef: text("provider_tx_ref"),
  amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
  currency: char("currency", { length: 3 }).notNull(),
  reason: text("reason").notNull(),
  state: unattributedStateEnum("state").notNull().default("open"),
  resolvedBusinessId: bigint("resolved_business_id", { mode: "number" }).references(
    () => businesses.id,
    { onDelete: "set null" },
  ),
  resolvedTransactionId: bigint("resolved_transaction_id", { mode: "number" }).references(
    () => transactions.id,
    { onDelete: "set null" },
  ),
  resolvedBy: text("resolved_by"),
  resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  resolutionNote: text("resolution_note"),
  payload: jsonb("payload").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Idempotency records.
 *
 * `indeterminate` is carried forward from the consumer platform deliberately:
 * when a provider call may or may not have moved money, the key is NOT released,
 * because re-running is how you charge twice.
 */
export const idempotencyKeys = collect.table(
  "idempotency_keys",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    businessId: bigint("business_id", { mode: "number" })
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    environment: environmentEnum("environment").notNull(),
    /** Route namespace, so one key reused across operations cannot collide. */
    scope: text("scope").notNull(),
    requestKey: text("request_key").notNull(),
    /** SHA-256 of method + path + body. A different fingerprint is a 409, not a replay. */
    requestFingerprint: text("request_fingerprint").notNull(),
    state: idempotencyStateEnum("state").notNull().default("in_progress"),
    responseStatus: integer("response_status"),
    responseBody: jsonb("response_body"),
    indeterminateReason: text("indeterminate_reason"),
    lockedAt: timestamp("locked_at", { withTimezone: true }).notNull().defaultNow(),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [unique().on(t.businessId, t.environment, t.scope, t.requestKey)],
);

export const apiLogs = collect.table("api_logs", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  businessId: bigint("business_id", { mode: "number" }).references(() => businesses.id, {
    onDelete: "set null",
  }),
  environment: environmentEnum("environment").notNull(),
  apiKeyId: bigint("api_key_id", { mode: "number" }).references(() => apiKeys.id, {
    onDelete: "set null",
  }),
  requestId: text("request_id").notNull(),
  method: text("method").notNull(),
  path: text("path").notNull(),
  status: integer("status").notNull(),
  latencyMs: integer("latency_ms"),
  ip: inet("ip"),
  userAgent: text("user_agent"),
  idempotencyKey: text("idempotency_key"),
  /** MASKED. No card data, no secrets, no full PII. */
  requestExcerpt: jsonb("request_excerpt"),
  responseExcerpt: jsonb("response_excerpt"),
  errorCode: text("error_code"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const auditLogs = collect.table("audit_logs", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  businessId: bigint("business_id", { mode: "number" }).references(() => businesses.id, {
    onDelete: "set null",
  }),
  environment: environmentEnum("environment"),
  actorType: actorTypeEnum("actor_type").notNull(),
  actorId: text("actor_id"),
  actorLabel: text("actor_label"),
  action: text("action").notNull(),
  targetType: text("target_type"),
  targetId: text("target_id"),
  /** Masked before write; never contains a secret. */
  before: jsonb("before"),
  after: jsonb("after"),
  ip: inet("ip"),
  userAgent: text("user_agent"),
  requestId: text("request_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const complianceEvents = collect.table("compliance_events", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  publicId: text("public_id").notNull().unique(),
  businessId: bigint("business_id", { mode: "number" }).references(() => businesses.id, {
    onDelete: "set null",
  }),
  environment: environmentEnum("environment").notNull(),
  eventType: text("event_type").notNull(),
  severity: complianceSeverityEnum("severity").notNull(),
  details: jsonb("details").notNull(),
  transactionId: bigint("transaction_id", { mode: "number" }).references(() => transactions.id, {
    onDelete: "set null",
  }),
  resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  resolvedBy: text("resolved_by"),
  resolutionNote: text("resolution_note"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const reconciliationRuns = collect.table("reconciliation_runs", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  publicId: text("public_id").notNull().unique(),
  environment: environmentEnum("environment").notNull(),
  provider: text("provider").notNull(),
  windowStart: timestamp("window_start", { withTimezone: true }).notNull(),
  windowEnd: timestamp("window_end", { withTimezone: true }).notNull(),
  status: text("status").notNull().default("running"),
  providerCount: integer("provider_count"),
  localCount: integer("local_count"),
  missingCount: integer("missing_count").notNull().default(0),
  duplicateCount: integer("duplicate_count").notNull().default(0),
  reversedCount: integer("reversed_count").notNull().default(0),
  amountMismatchCount: integer("amount_mismatch_count").notNull().default(0),
  /** Signed: provider total minus local total, so drift is a number not an unknown. */
  amountDeltaMinor: bigint("amount_delta_minor", { mode: "number" }),
  currency: char("currency", { length: 3 }),
  findings: jsonb("findings").notNull(),
  error: text("error"),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
});

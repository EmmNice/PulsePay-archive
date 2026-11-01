/**
 * Gift-card vouchers: one row per voucher PulsePay has bought on a customer's behalf.
 *
 * The voucher order is what the customer paid for; the ledger row is the payment. They are separate
 * because the debit is final at once, while the voucher can stay pending, arrive later or be refunded.
 *
 * The code and PIN together are a bearer instrument (like PAN plus CVV). Write them only via
 * `encryptPii`, read them only on the re-authenticated reveal path, and never put them in notes,
 * logs, provider-event payloads or emails. `voucherSerial` is plaintext so support can identify a voucher.
 */
import {
  pgTable,
  serial,
  integer,
  varchar,
  text,
  numeric,
  timestamp,
  index,
  uniqueIndex,
  jsonb,
} from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

/**
 * Our own lifecycle, separate from the provider's `providerStatus` string.
 *
 *   pending:  customer debited, provider accepted or not yet answered. The reconciler owns the row.
 *   issued:   a code is stored. The only state in which a customer may see a code.
 *   failed:   the provider says no voucher exists. Awaiting or holding a refund.
 *   refunded: the debit has been returned. Terminal.
 */
export const VOUCHER_ORDER_STATUSES = ["pending", "issued", "failed", "refunded"] as const;
export type VoucherOrderStatus = (typeof VOUCHER_ORDER_STATUSES)[number];

export const voucherOrders = pgTable(
  "voucher_orders",
  {
    id: serial("id").primaryKey(),

    /** Who bought it. `varchar` to match `users.id`. */
    userId: varchar("user_id").notNull(),

    /**
     * The ledger row that paid for this voucher.
     *
     * Unique so one debit can never produce two vouchers, even if a retry gets past the idempotency
     * middleware.
     */
    transactionId: integer("transaction_id").notNull(),

    /** Which fulfilment house owns this row. `suregifts` today. Never shown to a customer. */
    provider: varchar("provider", { length: 40 }).notNull().default("suregifts"),

    /**
     * Our order reference, sent to the provider and used to requery.
     *
     * Unique and minted once before the order call, never recomputed (see `vtpass.ts`), so a re-order
     * against the same reference fails instead of charging twice.
     */
    providerReference: text("provider_reference").notNull(),

    /** The provider's order id. For forensics and support only, never customer-facing. */
    providerOrderNumber: text("provider_order_number"),

    /** The provider's product code the order was placed against, e.g. `SGF_4`. */
    productCode: varchar("product_code", { length: 60 }).notNull(),

    /**
     * The product's display name at purchase time. Snapshotted because the provider's catalogue
     * changes without notice and a receipt must show what was bought.
     */
    productName: text("product_name"),

    /** What the voucher is worth. */
    faceValue: numeric("face_value", { precision: 12, scale: 2 }).notNull(),

    /**
     * What the customer was debited. Differs from `faceValue` with discounts, fees or promotional prices.
     */
    amountPaid: numeric("amount_paid", { precision: 12, scale: 2 }).notNull(),

    /**
     * What the provider charged us (their `amountDue`, after discounts and fees), i.e. what left our
     * float. Needed to work out gift-card margin. Null until known from an order-history read.
     */
    providerAmountDue: numeric("provider_amount_due", { precision: 12, scale: 2 }),

    currency: varchar("currency", { length: 3 }).notNull().default("NGN"),

    /** See `VOUCHER_ORDER_STATUSES`. */
    status: varchar("status", { length: 20 }).notNull().default("pending"),

    /** The provider's own last status string, kept raw for forensics. */
    providerStatus: text("provider_status"),

    /**
     * The voucher code, AES-256-GCM encrypted via `encryptPii`. Never logged, listed or put on a
     * receipt; readable only on the reveal path after a PIN or biometric step-up.
     */
    voucherCodeEncrypted: text("voucher_code_encrypted"),

    /** The redemption PIN, encrypted the same way. */
    voucherPinEncrypted: text("voucher_pin_encrypted"),

    /**
     * The voucher serial, in plaintext. Identifies the voucher to support without being spendable,
     * like a card's last four digits.
     */
    voucherSerial: text("voucher_serial"),

    /**
     * Remaining balance, as last reported by the provider's `VOUCHER_UPDATED` webhook.
     *
     * A snapshot of the provider's value, never decremented locally, because redemptions happen at
     * merchants without us. `balanceUpdatedAt` lets the UI show staleness and tells null from zero.
     */
    balance: numeric("balance", { precision: 12, scale: 2 }),
    balanceUpdatedAt: timestamp("balance_updated_at"),

    /** The provider's stated expiry. Informational: they extend rather than expire in practice. */
    expiresAt: timestamp("expires_at"),

    /**
     * When the code was last shown, and how many times. An audit trail for disputes, not a rate
     * limiter (`financialLimiter` and the PIN gate do that).
     */
    revealedAt: timestamp("revealed_at"),
    revealCount: integer("reveal_count").notNull().default(0),

    /** Reconciler bookkeeping: when this row was last requeried, and how often. */
    lastRequeryAt: timestamp("last_requery_at"),
    requeryCount: integer("requery_count").notNull().default(0),

    /** Operator-facing reason a row ended `failed`. Never carries a code or PIN. */
    failureReason: text("failure_reason"),

    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => ({
    /** The double-charge guard. See `providerReference`. */
    providerReferenceIdx: uniqueIndex("voucher_orders_provider_reference_idx").on(
      t.providerReference,
    ),
    /** One voucher order per ledger row. See `transactionId`. */
    transactionIdx: uniqueIndex("voucher_orders_transaction_idx").on(t.transactionId),
    /** The customer's own list, newest first. */
    userIdx: index("voucher_orders_user_idx").on(t.userId, t.createdAt),
    /** The reconciler's sweep: unresolved rows, oldest requery first. */
    sweepIdx: index("voucher_orders_sweep_idx").on(t.status, t.lastRequeryAt),
  }),
);

/**
 * Every inbound provider webhook, recorded before it is acted on.
 *
 * The provider retries up to five times and treats a timeout as failure, so duplicates arrive.
 * The INSERT on unique `idempotencyKey` is the claim: the winner processes, others get a unique
 * violation and answer 200. `ORDER_UPDATED` bodies contain the code and PIN, so `payload` goes
 * through `redactOrder` first.
 */
export const voucherWebhookEvents = pgTable(
  "voucher_webhook_events",
  {
    id: serial("id").primaryKey(),

    /** Derived from the event's contents. Unique; this is the dedupe. */
    idempotencyKey: text("idempotency_key").notNull(),

    /** `ORDER_UPDATED` or `VOUCHER_UPDATED`. */
    eventType: text("event_type").notNull(),

    /** Our reference, as echoed by the provider. The only field that finds the order. */
    providerReference: text("provider_reference"),
    providerOrderNumber: text("provider_order_number"),
    orderStatus: text("order_status"),

    /** Filled once the event has been tied to one of our rows. Null means it never was. */
    voucherOrderId: integer("voucher_order_id"),

    /** Redacted. Never contains a voucher code or PIN. */
    payload: jsonb("payload"),

    /** What we did about it, for the audit trail: settled_issued, unknown_reference, … */
    outcome: text("outcome"),

    receivedAt: timestamp("received_at").notNull().defaultNow(),
    processedAt: timestamp("processed_at"),
  },
  (t) => ({
    keyIdx: uniqueIndex("voucher_webhook_events_key_idx").on(t.idempotencyKey),
    referenceIdx: index("voucher_webhook_events_reference_idx").on(t.providerReference),
  }),
);

export type VoucherWebhookEvent = typeof voucherWebhookEvents.$inferSelect;

/**
 * Omits the secrets as well as generated columns, so a plaintext code cannot be inserted from
 * request data. Codes are written only by the path that encrypts them.
 */
export const insertVoucherOrderSchema = createInsertSchema(voucherOrders).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  voucherCodeEncrypted: true,
  voucherPinEncrypted: true,
  revealedAt: true,
  revealCount: true,
  lastRequeryAt: true,
  requeryCount: true,
});

export type VoucherOrder = typeof voucherOrders.$inferSelect;
export type InsertVoucherOrder = z.infer<typeof insertVoucherOrderSchema>;

/**
 * Columns safe to return to a customer or list. The reveal path selects the encrypted columns
 * explicitly, so every read of a secret is visible at the call site.
 */
export const VOUCHER_ORDER_PUBLIC_COLUMNS = [
  "id",
  "transactionId",
  "productCode",
  "productName",
  "faceValue",
  "amountPaid",
  "currency",
  "status",
  "voucherSerial",
  "expiresAt",
  "revealedAt",
  "createdAt",
] as const;

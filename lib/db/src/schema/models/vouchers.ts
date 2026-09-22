/**
 * Gift-card vouchers.
 *
 * One row per voucher PulsePay has bought on a customer's behalf. A new `models/` file rather than
 * another thousand lines in `schema.ts`, matching where `auth.ts` and `staff.ts` went: this is a
 * fresh domain with no existing neighbours to sit beside.
 *
 * ## What a row is
 *
 * A voucher order is the *thing the customer paid for*, and the ledger row is the *payment*. They are
 * separate because their lifecycles are: the debit is final the moment it lands, while the voucher
 * behind it can still be `pending` at the provider, arrive minutes later, or never arrive at all and
 * be refunded. Collapsing the two into a transaction row with extra columns — which is how the bill
 * products grew — is what makes "was the customer charged" and "did the customer get it" the same
 * question, and they are not.
 *
 * ## The secrets
 *
 * `voucherCodeEncrypted` and `voucherPinEncrypted` are a BEARER INSTRUMENT: whoever holds the pair
 * can spend the money, exactly like a PAN plus CVV. They are therefore treated the way
 * `virtualCards.fullCardNumberEncrypted` is treated:
 *
 *   · written only through `encryptPii` (AES-256-GCM, per-value IV) and never in plaintext;
 *   · never selected by a list or history query — only by the one reveal path, which re-authenticates
 *     the customer first;
 *   · never put in `transactions.note`, a log line, a provider-events payload or an email.
 *
 * `voucherSerial` is deliberately NOT encrypted. It identifies a voucher for support without being
 * able to spend it, which is the same trade a card's last four makes, and support needs something to
 * work from that does not require decrypting a secret.
 *
 * ## Why `provider` is a column
 *
 * There is one voucher provider today. The column exists because `transactions.billProvider` had to
 * be added retrospectively for exactly this reason, and its docblock records what that cost: once a
 * second provider appears, every reconciler needs to know which one owns a row, and a naming
 * convention on the reference is not enough when one provider's reference is not recomputable.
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
 * Our own lifecycle, which is NOT the provider's status string.
 *
 *   pending  — the customer has been debited and the provider has accepted or not yet answered.
 *              The reconciler owns this row until it moves.
 *   issued   — a voucher code is stored. This is the only state a customer may be shown a code in.
 *   failed   — the provider stated that no voucher exists. Awaiting or holding a refund.
 *   refunded — the debit has been returned. Terminal.
 *
 * Kept separate from `providerStatus` so their vocabulary can change without touching ours, and so
 * `PARTIALLY_COMPLETED` — which has no equivalent here — cannot be stored as though it were a
 * resolution.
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
     * NOT NULL and UNIQUE: a voucher order exists only because money moved, and one debit must never
     * be able to produce two voucher orders. That uniqueness is the last line of defence behind the
     * idempotency middleware — if a retry ever slipped past it, this constraint turns a double
     * purchase into a failed insert instead of two gift cards for one payment.
     */
    transactionId: integer("transaction_id").notNull(),

    /** Which fulfilment house owns this row. `suregifts` today. Never shown to a customer. */
    provider: varchar("provider", { length: 40 }).notNull().default("suregifts"),

    /**
     * OUR order reference — the string sent to the provider and used to requery.
     *
     * UNIQUE, and minted once before the order call rather than derived later. Both properties come
     * from the lesson recorded in `vtpass.ts`: a reference that can be recomputed is a reference that
     * eventually stops matching the order it was meant to find, and for a voucher that means paying
     * twice. The unique index also makes an accidental re-order against the same reference a database
     * error rather than a silent second charge.
     */
    providerReference: text("provider_reference").notNull(),

    /** THEIR order id. Operational only — forensics and support tickets, never customer-facing. */
    providerOrderNumber: text("provider_order_number"),

    /** The provider's product code the order was placed against, e.g. `SGF_4`. */
    productCode: varchar("product_code", { length: 60 }).notNull(),

    /**
     * The product's display name AT PURCHASE TIME.
     *
     * Snapshotted rather than joined. The catalogue is the provider's and changes without telling us;
     * a receipt for a gift card bought last year must still say what was bought, not what that
     * product code happens to mean today. Same reasoning as the denormalised transaction snapshot on
     * support tickets.
     */
    productName: text("product_name"),

    /** What the voucher is worth. */
    faceValue: numeric("face_value", { precision: 12, scale: 2 }).notNull(),

    /**
     * What the customer was actually debited.
     *
     * Separate from `faceValue` because they diverge: a discount, a fee, or a promotional price all
     * make the amount paid differ from the amount on the card. Storing only one of the two means the
     * other has to be recomputed from rules that may since have changed.
     */
    amountPaid: numeric("amount_paid", { precision: 12, scale: 2 }).notNull(),

    /**
     * What the PROVIDER charged US — their `amountDue`, "after discounts and fees".
     *
     * A third money column, and it is not redundant with the other two. `faceValue` is what the
     * customer's voucher is worth, `amountPaid` is what the customer gave us, and this is what left
     * our float. All three can differ on the same row: the provider may bill a corporate discount off
     * face value, and we may price with a margin on top.
     *
     * Without it, the gross margin on gift cards is not recoverable from the database — it has to be
     * recomputed from whatever discount agreement was in force at the time, which is exactly the
     * "recompute from rules that may since have changed" trap `amountPaid` exists to avoid. Nullable
     * because it is only known once the order is placed, and only from an order-history read.
     */
    providerAmountDue: numeric("provider_amount_due", { precision: 12, scale: 2 }),

    currency: varchar("currency", { length: 3 }).notNull().default("NGN"),

    /** See `VOUCHER_ORDER_STATUSES`. */
    status: varchar("status", { length: 20 }).notNull().default("pending"),

    /** The provider's own last status string, kept raw for forensics. */
    providerStatus: text("provider_status"),

    /**
     * The voucher code, AES-256-GCM encrypted via `encryptPii`.
     *
     * Half of a bearer instrument. Never logged, never in a list query, never in a receipt. Readable
     * only through the reveal path, which requires a fresh PIN or biometric step-up.
     */
    voucherCodeEncrypted: text("voucher_code_encrypted"),

    /** The redemption PIN, encrypted the same way. The other half. */
    voucherPinEncrypted: text("voucher_pin_encrypted"),

    /**
     * The voucher serial, in plaintext and deliberately so.
     *
     * It identifies a voucher to the provider's support desk without being able to spend it — the
     * same trade a card's last four digits makes. Support having nothing safe to quote is how
     * plaintext codes end up in support tickets.
     */
    voucherSerial: text("voucher_serial"),

    /**
     * What is LEFT on the voucher, and when we last heard.
     *
     * A gift card is not spend-once. The provider supports partial redemption, split and merge, and
     * pushes a `VOUCHER_UPDATED` webhook each time a balance moves — so `faceValue` answers "what did
     * they buy" and only this answers "what can they still spend". A customer looking at a card they
     * half-used last month needs the second number, and showing them the first is a wrong figure
     * presented as a right one.
     *
     * Deliberately a STORED SNAPSHOT of a value the provider owns, never a figure we decrement
     * ourselves. Redemption happens at a merchant till with no involvement from us, so any local
     * arithmetic would drift the moment a redemption we never saw went through. `balanceUpdatedAt`
     * exists so the UI can say how stale the number is instead of implying it is live, and so a null
     * balance is distinguishable from a zero one.
     */
    balance: numeric("balance", { precision: 12, scale: 2 }),
    balanceUpdatedAt: timestamp("balance_updated_at"),

    /** The provider's stated expiry. Informational: they extend rather than expire in practice. */
    expiresAt: timestamp("expires_at"),

    /**
     * When the code was last shown, and how many times.
     *
     * An audit trail on access to a bearer secret, not a rate limiter — `financialLimiter` and the
     * PIN gate do that. This is what answers "who saw this code, and when" after a dispute, and it is
     * the voucher equivalent of the `card_credentials_revealed` security event.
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
 * ## Why the table is the deduplication
 *
 * The provider retries up to five times and counts a timeout as a failure, so the same event WILL
 * arrive twice — including after we processed it successfully but answered too slowly. `idempotencyKey`
 * is UNIQUE and the INSERT is the claim: whoever wins it processes the event, and everybody else gets a
 * unique violation and answers 200. An in-process set would let two workers both conclude "not seen",
 * which is the entire failure mode.
 *
 * ## Why `payload` is redacted
 *
 * An `ORDER_UPDATED` body contains the voucher code and PIN. This table is exactly the sort of thing
 * exported wholesale during an investigation, so the payload is passed through `redactOrder` before it
 * is written — a code in here is the same leak as a code in an application log.
 */
export const voucherWebhookEvents = pgTable(
  "voucher_webhook_events",
  {
    id: serial("id").primaryKey(),

    /** Derived from the event's own contents. UNIQUE — this is the dedupe. */
    idempotencyKey: text("idempotency_key").notNull(),

    /** `ORDER_UPDATED` or `VOUCHER_UPDATED`. */
    eventType: text("event_type").notNull(),

    /** OUR reference, as echoed by the provider. The only field that finds the order. */
    providerReference: text("provider_reference"),
    providerOrderNumber: text("provider_order_number"),
    orderStatus: text("order_status"),

    /** Filled once the event has been tied to one of our rows. Null means it never was. */
    voucherOrderId: integer("voucher_order_id"),

    /** REDACTED. Never contains a voucher code or PIN. */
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
 * `omit` covers the secrets as well as the generated columns.
 *
 * A voucher code must be written by the one path that encrypts it, not accepted from a parsed insert
 * payload — leaving it in this schema would make "insert a voucher order from request data" a
 * type-correct way to store a plaintext code.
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
 * The column set that is safe to return to a customer or render in a list.
 *
 * Named here rather than left to each query, so "select the voucher order" cannot accidentally mean
 * "select the voucher code too". The reveal path selects the encrypted columns explicitly, which
 * makes every read of a secret visible at the call site.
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

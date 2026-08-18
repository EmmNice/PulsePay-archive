/**
 * The `PaymentStore` implementation.
 *
 * Phase 5 defined the port; this is the SQL behind it. The engine still knows only
 * the port, so nothing here can change the order of the gates.
 *
 * THE ONE RULE THAT MAKES THIS FILE DIFFERENT FROM ORDINARY REPOSITORY CODE
 *
 *   Migration 0005 refuses any status change that does not declare its evidence, and
 *   the declaration is `SET LOCAL app.transition_evidence` — which is
 *   TRANSACTION-LOCAL. It must therefore be set inside the same transaction as the
 *   `UPDATE`, not before it and not in a different connection.
 *
 *   `withTenant` already opens a transaction and drops to `collect_app`, so the
 *   evidence is set inside that callback. `transitionWith` exists so no caller has to
 *   remember: it sets the evidence, the actor and the reason, then runs the work. A
 *   status update written without it fails loudly with `23514` rather than silently
 *   writing an unjustified transition.
 *
 * WHICH SCOPE EACH METHOD USES, AND WHY IT IS NOT UNIFORM
 *
 *   · Inbound delivery ingestion is SERVICE-scoped. A webhook has no merchant until
 *     it has been attributed, so there is no `business_id` to scope by — and
 *     `provider_webhook_events` and `unattributed_inflows` are platform tables with
 *     privileges revoked from `collect_app` precisely so this cannot be done from a
 *     tenant connection.
 *
 *   · Everything after attribution is TENANT-scoped. Once we know whose money it is,
 *     row-level security is the enforcement, and a repository bug returns nothing
 *     rather than another merchant's payment.
 *
 *   The asymmetry is the point. A single "does everything" scope would mean the
 *   credit path ran with cross-tenant privileges it does not need.
 */
import { and, desc, eq, or, sql } from "drizzle-orm";
import type { CollectDatabase, TenantScope } from "../db/client.js";
import type { DataEnvironment } from "../config/env.js";
import { type Money, fromStoredMinor, toStoredMinor } from "../money/index.js";
import { newPublicId } from "../db/ids.js";
import * as schema from "../db/schema/index.js";
import { emitWebhookEvent, paymentEventPayload } from "../webhooks/events.js";
import { postCollectionCredit } from "./ledger.js";
import type { CurrencyCode } from "../money/index.js";
import type { CollectTx } from "../db/client.js";
import type { AttributedPayment, PaymentStore, RecordedDelivery } from "./engine.js";
import type { EvidenceKind } from "./stateMachine.js";

/** Who or what caused a transition. Recorded in the audit row by the trigger. */
export interface TransitionActor {
  readonly actorType: "business_user" | "platform_staff" | "api_key" | "system";
  readonly actorId: string | null;
}

export const SYSTEM_ACTOR: TransitionActor = { actorType: "system", actorId: null };

/**
 * Declare the justification for a status change, inside the caller's transaction.
 *
 * The third argument to `set_config` is `true`, meaning transaction-local, so the
 * setting cannot outlive the transaction and leak onto a pooled connection — the same
 * reasoning as `app.business_id` in `db/client.ts`.
 *
 * Re-set on every call rather than once per transaction, because a unit of work that
 * performs two transitions with different evidence would otherwise silently attribute
 * the second to the first's justification.
 */
export async function declareEvidence(
  scope: TenantScope,
  evidence: EvidenceKind,
  actor: TransitionActor = SYSTEM_ACTOR,
  reason: string | null = null,
): Promise<void> {
  await scope.tx.execute(
    sql`SELECT set_config('app.transition_evidence', ${evidence}, true)`,
  );
  await scope.tx.execute(
    sql`SELECT set_config('app.actor_type', ${actor.actorType}, true)`,
  );
  await scope.tx.execute(
    sql`SELECT set_config('app.actor_id', ${actor.actorId ?? ""}, true)`,
  );
  await scope.tx.execute(
    sql`SELECT set_config('app.transition_reason', ${reason ?? ""}, true)`,
  );
}

/**
 * Run tenant-scoped work with evidence already declared.
 *
 * The signature is the safeguard: a status update reachable only through this helper
 * cannot be written without saying what justifies it.
 */
export async function transitionWith<T>(
  db: CollectDatabase,
  target: { readonly businessId: number; readonly environment: DataEnvironment },
  evidence: EvidenceKind,
  work: (scope: TenantScope) => Promise<T>,
  options: { readonly actor?: TransitionActor; readonly reason?: string | null } = {},
): Promise<T> {
  return db.withTenant(target, async (scope) => {
    await declareEvidence(scope, evidence, options.actor ?? SYSTEM_ACTOR, options.reason ?? null);
    return work(scope);
  });
}

/**
 * Read the payment and enqueue a provider-neutral event for it.
 *
 * The payload is built from the payment's OWN figures — its face amount and merchant
 * reference — not from the verified collection, because a merchant integrates against
 * their payment, not against our view of the provider's transaction. The event id is
 * minted here and threaded into the payload so the delivered body's `id` matches the
 * `webhook_events` row, which is what lets a merchant deduplicate.
 */
async function emitPaymentEvent(
  tx: CollectTx,
  input: {
    readonly businessId: number;
    readonly environment: DataEnvironment;
    readonly eventType: "payment.succeeded" | "payment.failed";
    readonly paymentId: number;
    readonly transactionId: number;
    readonly status: string;
  },
): Promise<void> {
  const rows = await tx
    .select({
      publicId: schema.payments.publicId,
      reference: schema.payments.reference,
      amountMinor: schema.payments.amountMinor,
      currency: schema.payments.currency,
      createdAt: schema.payments.createdAt,
    })
    .from(schema.payments)
    .where(eq(schema.payments.id, input.paymentId))
    .limit(1);
  const payment = rows[0];
  if (!payment) return;

  const eventId = newPublicId("webhookEvent");
  const payload = paymentEventPayload({
    eventType: input.eventType,
    eventId,
    paymentPublicId: payment.publicId,
    reference: payment.reference,
    amountMinor: payment.amountMinor,
    currency: payment.currency as CurrencyCode,
    status: input.status,
    createdAt: payment.createdAt,
  });

  await emitWebhookEvent(tx, {
    businessId: input.businessId,
    environment: input.environment,
    eventType: input.eventType,
    paymentId: input.paymentId,
    transactionId: input.transactionId,
    payload,
    now: new Date(),
  });
}

export interface PaymentStoreOptions {
  /** Attributed to transitions this store performs on the provider's behalf. */
  readonly actor?: TransitionActor;
}

export function createPaymentStore(
  db: CollectDatabase,
  options: PaymentStoreOptions = {},
): PaymentStore {
  const actor = options.actor ?? SYSTEM_ACTOR;

  return {
    async recordDelivery(delivery): Promise<RecordedDelivery> {
      /*
       * The INSERT *is* the deduplication.
       *
       * `ON CONFLICT DO NOTHING` against the unique index on
       * (provider, environment, provider_event_id) means two concurrent redeliveries
       * cannot both be first: exactly one insert reports a row, the other reports none.
       * A read-then-write would let both pass the check and both credit.
       */
      return db.withService(async ({ tx }) => {
        const inserted = await tx
          .insert(schema.providerWebhookEvents)
          .values({
            environment: delivery.environment,
            provider: delivery.provider,
            providerEventId: delivery.providerEventId,
            eventType: delivery.eventType,
            signatureVerified: delivery.signatureVerified,
            amountMinor: delivery.reportedAmount ? toStoredMinor(delivery.reportedAmount) : null,
            currency: delivery.reportedAmount?.currency ?? null,
            status: "received",
            payload: delivery.payload,
          })
          .onConflictDoNothing({
            target: [
              schema.providerWebhookEvents.provider,
              schema.providerWebhookEvents.environment,
              schema.providerWebhookEvents.providerEventId,
            ],
          })
          .returning({ id: schema.providerWebhookEvents.id });

        return { firstDelivery: inserted.length === 1 };
      });
    },

    async findPaymentForCollection(query): Promise<AttributedPayment | null> {
      /*
       * Service-scoped, because attribution is what discovers the merchant. There is no
       * `business_id` to scope by until this returns.
       *
       * Two keys, tried in order:
       *
       *   1. our reference, which the provider echoes back
       *   2. the destination account number
       *
       * The second is not a fallback for tidiness. On a STATIC virtual account the
       * provider returns the same reference on every inflow, so the reference identifies
       * the ACCOUNT and not the payment — the account number is the only usable key
       * there. Both are attempted because we support both account kinds.
       */
      return db.withService(async ({ tx }) => {
        const byReference = query.reference
          ? await tx
              .select({
                paymentId: schema.payments.id,
                paymentPublicId: schema.payments.publicId,
                businessId: schema.payments.businessId,
                environment: schema.payments.environment,
                amountMinor: schema.payments.amountMinor,
                currency: schema.payments.currency,
                virtualAccountId: schema.payments.virtualAccountId,
              })
              .from(schema.payments)
              .where(
                and(
                  eq(schema.payments.reference, query.reference),
                  eq(schema.payments.environment, query.environment),
                ),
              )
              .limit(1)
          : [];

        let payment = byReference[0];

        if (!payment && query.destinationAccountNumber) {
          /*
           * Resolve through the virtual account.
           *
           * Ordered by `created_at DESC` and restricted to a non-terminal payment: a
           * static account accumulates payments over time, and attributing a new inflow
           * to the oldest one would credit a payment the merchant already considers
           * settled while leaving the current one unpaid.
           */
          const byAccount = await tx
            .select({
              paymentId: schema.payments.id,
              paymentPublicId: schema.payments.publicId,
              businessId: schema.payments.businessId,
              environment: schema.payments.environment,
              amountMinor: schema.payments.amountMinor,
              currency: schema.payments.currency,
              virtualAccountId: schema.payments.virtualAccountId,
            })
            .from(schema.payments)
            .innerJoin(
              schema.virtualAccounts,
              eq(schema.payments.virtualAccountId, schema.virtualAccounts.id),
            )
            .where(
              and(
                eq(schema.virtualAccounts.accountNumber, query.destinationAccountNumber),
                eq(schema.virtualAccounts.environment, query.environment),
                eq(schema.payments.environment, query.environment),
                or(
                  eq(schema.payments.status, "initialized"),
                  eq(schema.payments.status, "pending"),
                  eq(schema.payments.status, "processing"),
                  eq(schema.payments.status, "expired"),
                ),
              ),
            )
            .orderBy(desc(schema.payments.createdAt))
            .limit(1);
          payment = byAccount[0];
        }

        if (!payment) return null;

        // The financial record for this payment. Created alongside the payment, so its
        // absence is a data defect rather than a normal state.
        const transactions = await tx
          .select({
            id: schema.transactions.id,
            status: schema.transactions.status,
          })
          .from(schema.transactions)
          .where(eq(schema.transactions.paymentId, payment.paymentId))
          .orderBy(desc(schema.transactions.id))
          .limit(1);

        const transaction = transactions[0];
        if (!transaction) return null;

        /*
         * What the payer was told to send, which is NOT always the payment amount.
         *
         * For a dynamic virtual account the provider quotes a fee-inclusive figure — a
         * ₦100 payment collected as ₦102 — and it is stored on the virtual account as
         * `expected_amount_minor`. Comparing the verified inflow against the payment
         * amount instead would report every fee-inclusive collection as an overpayment.
         */
        let expectedMinor = payment.amountMinor;
        let amountSource: AttributedPayment["amountSource"] = "payment_amount";

        if (payment.virtualAccountId !== null) {
          const accounts = await tx
            .select({ expectedAmountMinor: schema.virtualAccounts.expectedAmountMinor })
            .from(schema.virtualAccounts)
            .where(eq(schema.virtualAccounts.id, payment.virtualAccountId))
            .limit(1);
          const quoted = accounts[0]?.expectedAmountMinor;
          if (quoted !== null && quoted !== undefined) {
            expectedMinor = quoted;
            amountSource = "provider_quoted_transfer_amount";
          }
        }

        return {
          paymentId: payment.paymentId,
          paymentPublicId: payment.paymentPublicId,
          transactionId: transaction.id,
          businessId: payment.businessId,
          environment: payment.environment,
          expectedAmount: fromStoredMinor(expectedMinor, payment.currency as Money["currency"]),
          amountSource,
          transactionStatus: transaction.status,
        };
      });
    },

    async creditCollection({ attributed, verified, evidence, discrepancies }) {
      /*
       * ONE transaction, both rows.
       *
       * The transaction and its payment must not be able to disagree, so they move
       * together or not at all. The database validates each edge against
       * `status_transition_rules` and writes both audit rows itself.
       *
       * `discrepancies` is accepted but not written here: the engine records those
       * separately AFTER the credit, deliberately, so a failure while writing a
       * non-authoritative disagreement cannot leave the merchant uncredited.
       */
      void discrepancies;

      await transitionWith(
        db,
        { businessId: attributed.businessId, environment: attributed.environment },
        evidence,
        async ({ tx }) => {
          // The provider name is read from the record rather than named here, so the store
          // stays provider-agnostic — it never hard-codes which provider a transaction used.
          const existing = await tx
            .select({ provider: schema.transactions.provider })
            .from(schema.transactions)
            .where(eq(schema.transactions.id, attributed.transactionId))
            .limit(1);
          const providerName = existing[0]?.provider ?? "unknown";

          /*
           * The double-entry posting, in the SAME transaction as the credit. A merchant's
           * balance and the transaction that produced it commit together or not at all —
           * the deferred balance trigger refuses the group if it does not sum to zero, so
           * a bug here cannot commit an unbalanced ledger. The provider fee used is the
           * one the provider REPORTED; none is invented (`FLW-LIMITS-FEES`).
           *
           * It runs BEFORE the transaction row is updated because its result — the platform
           * fee it resolved and the payable it derived — is what that row must record. The
           * two must not be able to disagree, and the only way to guarantee that is for one
           * to be computed from the other rather than alongside it. (The status triggers
           * fire `ON UPDATE OF status`, so ordering the posting first changes nothing about
           * the transition evidence, which is transaction-local and already declared.)
           */
          const posting = await postCollectionCredit(tx, {
            businessId: attributed.businessId,
            environment: attributed.environment,
            transactionId: attributed.transactionId,
            provider: providerName,
            gross: verified.amount,
            providerFeeReported: verified.providerFee,
            method: verified.method,
            providerReference: verified.reference,
            providerSessionRef: verified.providerSessionRef,
            now: new Date(),
          });

          await tx
            .update(schema.transactions)
            .set({
              status: "successful",
              // Both are required by `transactions_successful_needs_provider_id`. There is
              // deliberately no way to record a success without what proves it.
              providerTransactionId: verified.providerTransactionId,
              completedAt: verified.paidAt ?? new Date(),
              providerReference: verified.reference,
              providerSessionRef: verified.providerSessionRef,
              /*
               * THE AMOUNT ACTUALLY COLLECTED, not the amount originally requested.
               *
               * A dynamic virtual account is quoted fee-inclusive, so the payer sends MORE
               * than the payment's face amount — ₦5,102 against a ₦5,000 request. The face
               * amount stays on `payments.amount_minor`, which is the merchant's intent;
               * this column is the financial record of what arrived, and it must agree with
               * what the ledger posted.
               *
               * Leaving it at the face amount made reconciliation report an `amount_mismatch`
               * against the provider for EVERY fee-inclusive collection, and showed the
               * merchant a net amount of zero. Found by the Phase 15 end-to-end suite.
               */
              grossAmountMinor: toStoredMinor(verified.amount),
              // Provider-reported, never recomputed. `fee_source` on the fee rows carries
              // that distinction.
              providerFeeMinor: verified.providerFee ? toStoredMinor(verified.providerFee) : 0,
              // Both taken from the posting, so the transaction row and the ledger cannot
              // drift apart. Zero platform fee when no rule applies — never a guessed rate.
              platformFeeMinor: toStoredMinor(posting.platformFee),
              netAmountMinor: toStoredMinor(posting.merchantPayable),
              paymentMethodCode: verified.method,
              settlementStatus: "awaiting_settlement",
              updatedAt: new Date(),
            })
            .where(eq(schema.transactions.id, attributed.transactionId));

          await tx
            .update(schema.payments)
            .set({ status: "succeeded", updatedAt: new Date() })
            .where(eq(schema.payments.id, attributed.paymentId));

          // Enqueued in the SAME transaction as the credit: no credit without an event,
          // no event without a credit.
          await emitPaymentEvent(tx, {
            businessId: attributed.businessId,
            environment: attributed.environment,
            eventType: "payment.succeeded",
            paymentId: attributed.paymentId,
            transactionId: attributed.transactionId,
            status: "succeeded",
          });
        },
        { actor, reason: `Verified collection ${verified.providerTransactionId}.` },
      );
    },

    async recordDecline({ attributed, verified, reason }) {
      await transitionWith(
        db,
        { businessId: attributed.businessId, environment: attributed.environment },
        "provider_verified",
        async ({ tx }) => {
          await tx
            .update(schema.transactions)
            .set({
              status: "failed",
              // `transactions_failed_needs_reason` requires one of these. An unexplained
              // failure cannot be answered when the merchant's customer asks.
              failureCode: verified.providerStatusRaw || "provider_declined",
              failureMessage: reason,
              providerTransactionId: verified.providerTransactionId,
              providerSessionRef: verified.providerSessionRef,
              updatedAt: new Date(),
            })
            .where(eq(schema.transactions.id, attributed.transactionId));

          await tx
            .update(schema.payments)
            .set({ status: "failed", updatedAt: new Date() })
            .where(eq(schema.payments.id, attributed.paymentId));

          await emitPaymentEvent(tx, {
            businessId: attributed.businessId,
            environment: attributed.environment,
            eventType: "payment.failed",
            paymentId: attributed.paymentId,
            transactionId: attributed.transactionId,
            status: "failed",
          });
        },
        { actor, reason },
      );
    },

    async recordDiscrepancy(input) {
      // Tenant-scoped: a discrepancy belongs to the merchant whose payment it concerns,
      // and appears in their dashboard as well as the admin queue.
      await db.withTenant(
        { businessId: input.businessId, environment: input.environment },
        async ({ tx }) => {
          await tx.insert(schema.paymentDiscrepancies).values({
            publicId: newPublicId("discrepancy"),
            businessId: input.businessId,
            environment: input.environment,
            paymentId: input.paymentId,
            transactionId: input.transactionId,
            provider: input.provider,
            providerTransactionId: input.providerTransactionId,
            kind: input.kind as (typeof schema.discrepancyKindEnum.enumValues)[number],
            expectedAmountMinor: input.expectedAmount
              ? toStoredMinor(input.expectedAmount)
              : null,
            actualAmountMinor: input.actualAmount ? toStoredMinor(input.actualAmount) : null,
            currency: input.currency,
            detail: input.detail,
            payload: input.payload ?? {},
          });
        },
      );
    },

    async recordUnattributedInflow(input) {
      // Service-scoped by necessity: there is no merchant. That is the whole condition
      // being recorded, and `unattributed_inflows` is a platform table for that reason.
      await db.withService(async ({ tx }) => {
        await tx.insert(schema.unattributedInflows).values({
          publicId: newPublicId("unattributedInflow"),
          environment: input.environment,
          provider: input.provider,
          providerTransactionId: input.providerTransactionId,
          destinationAccountNumber: input.destinationAccountNumber,
          providerTxRef: input.reference,
          /*
           * The amount is NOT NULL on this table, and the only figure available here is
           * the delivery's own claim — the verify was never reached, because there was no
           * merchant to verify for. Zero records the arrival without asserting a value we
           * have not confirmed; the `reason` says so, and the payload holds the raw body.
           */
          amountMinor: input.amount ? toStoredMinor(input.amount) : 0,
          currency: input.amount?.currency ?? "NGN",
          reason: input.reason,
          payload: input.payload ?? {},
        });
      });
    },

    async markDeliveryProcessed(input) {
      await db.withService(async ({ tx }) => {
        await tx
          .update(schema.providerWebhookEvents)
          .set({
            status: input.status,
            failureReason: input.failureReason,
            processedAt: new Date(),
            attempts: sql`${schema.providerWebhookEvents.attempts} + 1`,
            /*
             * Only ever SET, never cleared. `input.transactionId` is undefined for an
             * outcome that never reached attribution, and spreading undefined here would
             * be a no-op in Drizzle — but writing `?? null` would actively erase a link
             * established by an earlier delivery of the same event, which is precisely
             * the row a redelivery touches.
             */
            ...(input.transactionId === undefined ? {} : { transactionId: input.transactionId }),
          })
          .where(
            and(
              eq(schema.providerWebhookEvents.provider, input.provider),
              eq(schema.providerWebhookEvents.environment, input.environment),
              eq(schema.providerWebhookEvents.providerEventId, input.providerEventId),
            ),
          );
      });
    },
  };
}

/**
 * Expire payments nobody acted on.
 *
 * Separate from the store because it is a scheduled sweep rather than part of request
 * handling, and because it is the one caller whose evidence is `expiry_sweep` — which
 * the database permits to write ONLY `expired`. If this function is ever extended to
 * conclude an outcome, migration 0005 refuses it.
 *
 * Returns the payments it expired, so the caller can log a count rather than guessing.
 */
export async function expirePayments(
  db: CollectDatabase,
  environment: DataEnvironment,
  now: Date = new Date(),
): Promise<readonly string[]> {
  // Service-scoped for the scan: the sweep spans every merchant, and asking each
  // tenant in turn would need a merchant list before it could find the work.
  const due = await db.withService(async ({ tx }) =>
    tx
      .select({
        id: schema.payments.id,
        publicId: schema.payments.publicId,
        businessId: schema.payments.businessId,
      })
      .from(schema.payments)
      .where(
        and(
          eq(schema.payments.environment, environment),
          or(
            eq(schema.payments.status, "initialized"),
            eq(schema.payments.status, "pending"),
            eq(schema.payments.status, "processing"),
          ),
          sql`${schema.payments.expiresAt} IS NOT NULL AND ${schema.payments.expiresAt} <= ${now}`,
        ),
      )
      .limit(500),
  );

  const expired: string[] = [];
  for (const payment of due) {
    /*
     * One transaction per payment, deliberately.
     *
     * A single batch UPDATE would be faster and would mean one payment failing a
     * constraint rolled back the whole sweep — so a single stuck payment would block
     * every other merchant's expiries indefinitely.
     */
    await transitionWith(
      db,
      { businessId: payment.businessId, environment },
      "expiry_sweep",
      async ({ tx }) => {
        /*
         * Re-checked against the non-terminal statuses inside the transaction.
         *
         * The scan above ran in a different transaction, so a payment can have been
         * credited by an inbound webhook in between. Without this predicate the sweep
         * would attempt `succeeded → expired`, which the database refuses — correctly,
         * but as an error rather than as the no-op it actually is.
         */
        await tx
          .update(schema.payments)
          .set({ status: "expired", updatedAt: now })
          .where(
            and(
              eq(schema.payments.id, payment.id),
              or(
                eq(schema.payments.status, "initialized"),
                eq(schema.payments.status, "pending"),
                eq(schema.payments.status, "processing"),
              ),
            ),
          );
      },
      { reason: "Expired by the scheduled sweep; no payer action within the window." },
    );
    expired.push(payment.publicId);
  }
  return expired;
}

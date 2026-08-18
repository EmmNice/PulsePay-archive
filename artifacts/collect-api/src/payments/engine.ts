/**
 * The payment engine.
 *
 * Orchestrates the five gates over a provider and a store. It knows the ORDER of
 * the gates and what to do with each outcome, and nothing else — not Flutterwave,
 * not SQL.
 *
 * WHY THE STORE IS A PORT
 *
 *   The engine takes a `PaymentStore` interface rather than a database handle. That
 *   is not for testability alone: the ordering rules here are the most
 *   safety-critical logic in the platform, and they should be readable without
 *   Drizzle, RLS and transaction scoping in the same file. The repository that
 *   implements this port is where the SQL lives, and migration 0005 enforces the
 *   state machine independently — so a bug in the repository cannot produce an
 *   illegal transition, it can only produce an error.
 *
 * WHAT "ACKNOWLEDGE BEFORE VERIFY" BUYS
 *
 *   Gate 3 persists the raw delivery and lets the caller answer the provider
 *   immediately, BEFORE the server-to-server verify. A provider that does not get a
 *   prompt acknowledgement retries, and retries arriving while we are mid-verify turn
 *   one inflow into several concurrent credit attempts.
 *
 *   Persisting first means the acknowledgement never loses information: if the
 *   process dies immediately after, the delivery is on disk and the reconciliation
 *   sweep finds it. Answering first and persisting second would lose it.
 *
 * WHAT THIS ENGINE WILL NOT DO
 *
 *   · credit anything from a webhook body            (only a verify is authoritative)
 *   · mark a payment failed on a timeout             (that is indeterminate)
 *   · drop an inflow it cannot attribute             (it becomes a queue item)
 *   · treat a redelivery as an error                 (providers redeliver)
 */
import type { CollectionProvider } from "../providers/CollectionProvider.js";
import type {
  InboundWebhookContext,
  NormalizedInboundEvent,
  VerifiedCollection,
} from "../providers/types.js";
import type { DataEnvironment } from "../config/env.js";
import type { Money } from "../money/index.js";
import {
  type Discrepancy,
  type Expectation,
  gateAuthentication,
  gateDeduplication,
  matchVerifiedCollection,
} from "./verification.js";

/** A payment the engine has attributed an inflow to. */
export interface AttributedPayment {
  readonly paymentId: number;
  readonly paymentPublicId: string;
  readonly transactionId: number;
  readonly businessId: number;
  readonly environment: DataEnvironment;
  readonly expectedAmount: Money;
  readonly amountSource: Expectation["amountSource"];
  /** So a redelivery for an already-credited payment is recognised as a no-op. */
  readonly transactionStatus: string;
}

export interface RecordedDelivery {
  /** False when this provider event id has been seen before. Gate 2. */
  readonly firstDelivery: boolean;
}

/**
 * Everything the engine needs from storage.
 *
 * Deliberately narrow. Each method is one thing the engine must be able to do, and a
 * method that is not here is a capability the engine does not have — it cannot, for
 * instance, delete a delivery or edit an amount.
 */
export interface PaymentStore {
  /**
   * Persist the raw delivery. MUST be idempotent on (provider, environment, eventId).
   *
   * The uniqueness is a database constraint rather than a read-then-write, because
   * two concurrent redeliveries would both pass a read-then-write check.
   */
  recordDelivery(delivery: {
    readonly provider: string;
    readonly environment: DataEnvironment;
    readonly providerEventId: string;
    readonly eventType: string;
    readonly signatureVerified: boolean;
    readonly reportedAmount: Money | null;
    readonly payload: unknown;
  }): Promise<RecordedDelivery>;

  /** Attribute an inflow: by our reference, else by the destination account. */
  findPaymentForCollection(query: {
    readonly environment: DataEnvironment;
    readonly reference: string | null;
    readonly destinationAccountNumber: string | null;
  }): Promise<AttributedPayment | null>;

  /**
   * Move the transaction and its payment to a verified success, atomically.
   *
   * One call, so the two cannot diverge. The implementation performs a single locked
   * transition; the database refuses it if the edge or the evidence is wrong.
   */
  creditCollection(input: {
    readonly attributed: AttributedPayment;
    readonly verified: VerifiedCollection;
    readonly evidence: "provider_verified" | "reconciliation";
    readonly discrepancies: readonly Discrepancy[];
  }): Promise<void>;

  /** Record a verified decline. */
  recordDecline(input: {
    readonly attributed: AttributedPayment;
    readonly verified: VerifiedCollection;
    readonly reason: string;
  }): Promise<void>;

  /** Put a hold in the discrepancy queue. */
  recordDiscrepancy(input: {
    readonly businessId: number;
    readonly environment: DataEnvironment;
    readonly paymentId: number | null;
    readonly transactionId: number | null;
    readonly provider: string;
    readonly providerTransactionId: string | null;
    readonly kind: string;
    readonly expectedAmount: Money | null;
    readonly actualAmount: Money | null;
    readonly currency: string;
    readonly detail: string;
    readonly payload: unknown;
  }): Promise<void>;

  /** An inflow with no merchant. Never dropped. */
  recordUnattributedInflow(input: {
    readonly environment: DataEnvironment;
    readonly provider: string;
    readonly providerTransactionId: string | null;
    readonly destinationAccountNumber: string | null;
    readonly reference: string | null;
    readonly amount: Money | null;
    readonly reason: string;
    readonly payload: unknown;
  }): Promise<void>;

  /** Close out the delivery record with what happened to it. */
  markDeliveryProcessed(input: {
    readonly provider: string;
    readonly environment: DataEnvironment;
    readonly providerEventId: string;
    readonly status: string;
    readonly failureReason: string | null;
    /**
     * The transaction this delivery was attributed to, once it is known.
     *
     * Set for every outcome that reached attribution — credited, held, declined,
     * already-credited — and left undefined for the ones that did not, because an
     * unattributed inflow genuinely has no transaction and writing a guess would be
     * worse than writing nothing.
     *
     * Without this the inbound event and the transaction it credited share no key at
     * all: the delivery row is written BEFORE attribution, so `transaction_id` was
     * always null and the only remaining link was the provider-shaped `payload` blob.
     * That made "which webhook credited this payment?" unanswerable except by parsing
     * a provider's JSON shape in a query — which is exactly the kind of coupling the
     * provider abstraction exists to prevent.
     */
    readonly transactionId?: number;
  }): Promise<void>;
}

export interface EngineDeps {
  readonly provider: CollectionProvider;
  readonly store: PaymentStore;
  readonly environment: DataEnvironment;
}

/**
 * What the engine did.
 *
 * Every branch is named, so a caller logging this produces something answerable
 * rather than "processed: true".
 */
export type InboundOutcome =
  | { readonly kind: "credited"; readonly paymentPublicId: string; readonly amount: Money }
  | { readonly kind: "declined"; readonly paymentPublicId: string; readonly detail: string }
  | { readonly kind: "held"; readonly reason: string; readonly detail: string }
  | { readonly kind: "unattributed"; readonly detail: string }
  | { readonly kind: "duplicate"; readonly providerEventId: string }
  | { readonly kind: "ignored"; readonly eventType: string }
  | { readonly kind: "rejected"; readonly detail: string }
  /** The verify itself did not answer. Nothing is concluded. */
  | { readonly kind: "indeterminate"; readonly detail: string };

/**
 * The result the HTTP layer needs.
 *
 * `acknowledge` is separate from `outcome` because the two answer different
 * questions. We acknowledge an authenticated delivery even when we then hold it,
 * because a provider that is not acknowledged retries — and a retry does not help
 * with an overpayment. We do NOT acknowledge an unauthenticated one.
 */
export interface InboundResult {
  readonly acknowledge: boolean;
  readonly outcome: InboundOutcome;
}

export async function processInboundCollection(
  deps: EngineDeps,
  context: InboundWebhookContext,
): Promise<InboundResult> {
  const { provider, store, environment } = deps;

  // -- Gate 1: authenticate -------------------------------------------------
  const authentication = gateAuthentication(provider.authenticateWebhook(context));
  if (authentication.kind === "reject") {
    /*
     * Not acknowledged, and nothing persisted.
     *
     * An unauthenticated delivery is not evidence of anything, and storing every one
     * would hand an unauthenticated caller a way to fill our tables. It is also the
     * one case where we want the provider to keep retrying: if the failure is our
     * misconfigured secret, the retries are what let a real payment through once it
     * is fixed.
     */
    return { acknowledge: false, outcome: { kind: "rejected", detail: authentication.detail } };
  }

  const event: NormalizedInboundEvent = provider.parseWebhook(context);

  if (event.kind !== "collection.completed") {
    // Acknowledged so the provider stops retrying something we will never act on.
    // Providers add event types, and an unrecognised one must not be guessed into a
    // money movement.
    return { acknowledge: true, outcome: { kind: "ignored", eventType: event.eventTypeRaw } };
  }

  // -- Gate 2: deduplicate --------------------------------------------------
  const dedupe = gateDeduplication(event.providerEventId, false);
  if (dedupe.kind === "reject") {
    return { acknowledge: true, outcome: { kind: "rejected", detail: dedupe.detail } };
  }

  // -- Gate 3: persist, then the caller acknowledges ------------------------
  //
  // The insert IS the deduplication: uniqueness on (provider, environment, eventId)
  // is a constraint, so two concurrent redeliveries cannot both be the first.
  const recorded = await store.recordDelivery({
    provider: provider.name,
    environment,
    providerEventId: event.providerEventId,
    eventType: event.eventTypeRaw,
    signatureVerified: true,
    reportedAmount: event.reportedAmount,
    payload: context.parsedBody,
  });

  if (!recorded.firstDelivery) {
    // Ordinary traffic. Acknowledged, and deliberately not an error: an alert on
    // every provider retry is an alert nobody reads.
    return {
      acknowledge: true,
      outcome: { kind: "duplicate", providerEventId: event.providerEventId },
    };
  }

  // -- Attribution ---------------------------------------------------------
  const attributed = await store.findPaymentForCollection({
    environment,
    reference: event.reference,
    destinationAccountNumber: event.destinationAccountNumber,
  });

  if (!attributed) {
    /*
     * Money arrived that we cannot assign to a merchant.
     *
     * It becomes a row in an actionable queue, never a log line. The consumer
     * platform stops at a log line, which means an unattributed inflow is discovered
     * only when somebody happens to reconcile — and the money is real either way.
     */
    const detail =
      `No payment matches reference ${event.reference ?? "(none)"} or destination account ` +
      `${event.destinationAccountNumber ?? "(none)"} in ${environment}.`;
    await store.recordUnattributedInflow({
      environment,
      provider: provider.name,
      providerTransactionId: event.providerEventId,
      destinationAccountNumber: event.destinationAccountNumber,
      reference: event.reference,
      amount: event.reportedAmount,
      reason: detail,
      payload: context.parsedBody,
    });
    await store.markDeliveryProcessed({
      provider: provider.name,
      environment,
      providerEventId: event.providerEventId,
      status: "unattributed",
      failureReason: detail,
    });
    return { acknowledge: true, outcome: { kind: "unattributed", detail } };
  }

  // -- Gate 4: verify server-to-server -------------------------------------
  const verification = await provider.verifyCollectionByProviderId(event.providerEventId);

  if (verification.outcome === "indeterminate") {
    /*
     * The verify did not answer. NOTHING is concluded.
     *
     * Not failed — a timeout is our client giving up. Not pending-then-forgotten
     * either: the delivery row stays open so the reconciliation sweep retries it. The
     * one thing that must not happen is a state change on the strength of a call that
     * did not return.
     */
    // `reference`, not `message`: the indeterminate variant carries the reference to
    // re-query with, because an indeterminate outcome that cannot be resolved later is
    // just a lost payment with extra words.
    const detail =
      `Verification did not return a decision: ${verification.reason}` +
      (verification.reference ? ` Re-query reference ${verification.reference}.` : "");
    await store.markDeliveryProcessed({
      provider: provider.name,
      environment,
      providerEventId: event.providerEventId,
      status: "verification_indeterminate",
      failureReason: detail,
    });
    return { acknowledge: true, outcome: { kind: "indeterminate", detail } };
  }

  if (verification.outcome !== "success") {
    const detail =
      verification.outcome === "declined"
        ? `Provider declined verification: ${verification.message}`
        : `Verification failed: ${verification.message}`;
    await store.markDeliveryProcessed({
      provider: provider.name,
      environment,
      providerEventId: event.providerEventId,
      status: "verification_failed",
      failureReason: detail,
    });
    // Acknowledged: retrying the delivery will not change a verification error, and
    // the sweep is the correct retry mechanism.
    return { acknowledge: true, outcome: { kind: "rejected", detail } };
  }

  const verified = verification.value;

  // -- Gate 5: match, then a single transition ------------------------------
  const expectation: Expectation = {
    paymentPublicId: attributed.paymentPublicId,
    businessId: attributed.businessId,
    environment: attributed.environment,
    expectedAmount: attributed.expectedAmount,
    currency: attributed.expectedAmount.currency,
    amountSource: attributed.amountSource,
  };

  const match = matchVerifiedCollection(verified, expectation, {
    providerEventId: event.providerEventId,
    reportedAmount: event.reportedAmount,
    environment,
  });

  if (match.kind === "hold") {
    await store.recordDiscrepancy({
      businessId: attributed.businessId,
      environment: attributed.environment,
      paymentId: attributed.paymentId,
      transactionId: attributed.transactionId,
      provider: provider.name,
      providerTransactionId: verified.providerTransactionId,
      kind: match.reason,
      expectedAmount: attributed.expectedAmount,
      actualAmount: verified.amount,
      currency: attributed.expectedAmount.currency,
      detail: match.detail,
      payload: context.parsedBody,
    });
    await store.markDeliveryProcessed({
      provider: provider.name,
      environment,
      providerEventId: event.providerEventId,
      status: "held",
      failureReason: match.detail,
    });
    // The payment is deliberately left in its current state. A hold is not an
    // outcome, and writing one would tell the merchant something we do not know.
    return { acknowledge: true, outcome: { kind: "held", reason: match.reason, detail: match.detail } };
  }

  if (match.kind === "reject") {
    if (match.reason === "provider_declined") {
      await store.recordDecline({ attributed, verified, reason: match.detail });
    }
    // `provider_pending` writes nothing at all: the sweep will come back to it, and
    // recording a decline would be a false statement about a payment in flight.
    await store.markDeliveryProcessed({
      provider: provider.name,
      environment,
      providerEventId: event.providerEventId,
      status: match.reason,
      failureReason: match.detail,
    });
    return match.reason === "provider_declined"
      ? {
          acknowledge: true,
          outcome: {
            kind: "declined",
            paymentPublicId: attributed.paymentPublicId,
            detail: match.detail,
          },
        }
      : { acknowledge: true, outcome: { kind: "indeterminate", detail: match.detail } };
  }

  /*
   * A redelivery that arrived after the credit but was not caught by gate 2 —
   * possible if the first attempt died between recording the delivery and
   * completing the credit. The state machine would answer `noop`; asking here keeps
   * the engine from issuing a transition it knows is unnecessary.
   */
  if (attributed.transactionStatus === "successful") {
    await store.markDeliveryProcessed({
      provider: provider.name,
      environment,
      providerEventId: event.providerEventId,
      status: "already_credited",
      failureReason: null,
    });
    return {
      acknowledge: true,
      outcome: { kind: "duplicate", providerEventId: event.providerEventId },
    };
  }

  await store.creditCollection({
    attributed,
    verified,
    evidence: "provider_verified",
    discrepancies: match.discrepancies,
  });

  // Recorded alongside the credit, not instead of it. See `verification.ts`: a
  // non-authoritative disagreement must not withhold a merchant's money.
  for (const discrepancy of match.discrepancies) {
    await store.recordDiscrepancy({
      businessId: attributed.businessId,
      environment: attributed.environment,
      paymentId: attributed.paymentId,
      transactionId: attributed.transactionId,
      provider: provider.name,
      providerTransactionId: verified.providerTransactionId,
      kind: discrepancy.kind,
      expectedAmount: event.reportedAmount,
      actualAmount: verified.amount,
      currency: verified.amount.currency,
      detail: discrepancy.detail,
      payload: context.parsedBody,
    });
  }

  await store.markDeliveryProcessed({
    provider: provider.name,
    environment,
    providerEventId: event.providerEventId,
    status: "credited",
    failureReason: null,
    transactionId: attributed.transactionId,
  });

  return {
    acknowledge: true,
    outcome: {
      kind: "credited",
      paymentPublicId: attributed.paymentPublicId,
      amount: match.amount,
    },
  };
}

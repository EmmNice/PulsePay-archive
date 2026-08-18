/**
 * Payment routes.
 *
 * Thin adapters over `payments/collection.ts`. A route parses, calls, and serialises;
 * anything else belongs in the service, because logic in a route is reachable only
 * through HTTP and therefore testable only through HTTP.
 */
import {
  type CreatePaymentInput,
  createPayment,
  listPayments,
  readPayment,
} from "../payments/collection.js";
import type { TransitionActor } from "../payments/store.js";
import { errors } from "../http/errors.js";
import { type RequestContext, created, ok, requireActor } from "../http/pipeline.js";
import { auditFromRequest } from "../audit/context.js";
import type { RouteDefinition } from "../http/router.js";

/**
 * Who to record against a transition.
 *
 * An API key is `api_key` with the key's id; a signed-in user is `business_user` with
 * theirs. Both are recorded, because "which key created this payment" is the first
 * question asked when a merchant reports one they did not expect.
 */
function transitionActorFor(context: RequestContext): TransitionActor {
  const { actor } = requireActor(context);
  if (actor.kind === "api_key") return { actorType: "api_key", actorId: String(actor.apiKeyId) };
  if (actor.kind === "business_user") {
    return { actorType: "business_user", actorId: String(actor.businessUserId) };
  }
  /*
   * Unreachable: this route declares a merchant permission, and `authorize`
   * denies every merchant permission to a staff actor. Kept as a refusal rather
   * than a cast so that if that denial were ever weakened, a staff-created
   * payment fails loudly instead of being recorded as a business user's action —
   * which would put a false attribution into an append-only transition log.
   */
  throw errors.internal("Platform staff cannot create a payment. The pipeline is misconfigured.");
}

function apiKeyIdOf(context: RequestContext): number | null {
  const { actor } = requireActor(context);
  return actor.kind === "api_key" ? actor.apiKeyId : null;
}

export const createPaymentRoute: RouteDefinition<RequestContext> = {
  method: "POST",
  path: "/v1/payments",
  permission: "payments:write",
  /*
   * Idempotency is REQUIRED here.
   *
   * This is the route that creates a collection instrument, and a retried POST without
   * a key would create a second payment and a second virtual account for the same
   * order — so the payer could be shown two sets of transfer details and pay twice.
   */
  idempotency: { scope: "payments.create" },
  async handler(context) {
    const { tenant } = requireActor(context);
    const input = context.body as CreatePaymentInput;

    const payment = await createPayment(
      {
        db: context.deps.db,
        provider: context.deps.provider,
        environment: context.deps.environment,
        now: context.deps.now,
      },
      tenant,
      input,
      transitionActorFor(context),
      apiKeyIdOf(context),
    );

    auditFromRequest(context, {
      action: "payment.created",
      targetType: "payment",
      targetId: payment.id,
      after: { reference: payment.reference, amount: payment.amount, currency: payment.currency },
    });

    return created({ payment });
  },
};

export const getPaymentRoute: RouteDefinition<RequestContext> = {
  method: "GET",
  path: "/v1/payments/:paymentId",
  permission: "payments:read",
  async handler(context) {
    const { tenant } = requireActor(context);
    const payment = await readPayment(
      {
        db: context.deps.db,
        provider: context.deps.provider,
        environment: context.deps.environment,
        now: context.deps.now,
      },
      tenant,
      context.params.paymentId!,
    );

    /*
     * `not_found`, never `forbidden`, for another merchant's payment.
     *
     * A 403 would confirm the id exists, which is a disclosure on its own — an id is
     * guessable enough to enumerate. Row-level security makes this the honest answer
     * anyway: the query genuinely returned nothing, so we cannot distinguish "not yours"
     * from "not there" and neither can the response.
     */
    if (!payment) throw errors.notFound("Payment");
    return ok({ payment });
  },
};

export const listPaymentsRoute: RouteDefinition<RequestContext> = {
  method: "GET",
  path: "/v1/payments",
  permission: "payments:read",
  async handler(context) {
    const { tenant } = requireActor(context);
    const rawLimit = context.request.query.get("limit");
    // Bounded and defaulted. An unbounded list endpoint on a table that grows per
    // payment is a way for one request to read a merchant's entire history into memory.
    const limit = rawLimit ? Math.min(Math.max(Number(rawLimit), 1), 100) : 25;
    const status = context.request.query.get("status") ?? undefined;

    const payments = await listPayments(
      {
        db: context.deps.db,
        provider: context.deps.provider,
        environment: context.deps.environment,
        now: context.deps.now,
      },
      tenant,
      { limit, status },
    );
    return ok({ payments, hasMore: payments.length === limit });
  },
};

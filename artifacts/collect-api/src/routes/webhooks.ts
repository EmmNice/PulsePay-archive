/**
 * Provider webhook ingress.
 *
 * A thin adapter. All of the judgement lives in `processInboundCollection`, which knows
 * the order of the five gates, and in the state machine, which knows what a verified
 * inflow is allowed to change. This route's only jobs are to hand the engine the exact
 * bytes and to translate its answer into a status code.
 *
 * UNAUTHENTICATED AT THE ROUTE LEVEL, AUTHENTICATED AT THE PROVIDER LEVEL
 *
 *   The route declares `permission: null` because a provider does not hold one of our
 *   API keys. Authentication happens inside the engine, via
 *   `provider.authenticateWebhook`, which fails closed — an absent signature, an absent
 *   configured secret, and an unrecognised scheme all authenticate to false.
 *
 *   So "public" here means "not authenticated by OUR credential scheme", not
 *   "unauthenticated". The distinction is recorded in `publicReason` because a reader
 *   scanning the route table for public endpoints deserves to know which it is.
 *
 * WHY A FAILED DELIVERY IS NOT ALWAYS A 4xx
 *
 *   The status code is a retry instruction to the provider, and it is chosen for what
 *   we want them to do rather than to describe our internal state:
 *
 *     · authenticated and handled          → 200, stop retrying
 *     · authenticated and held/indeterminate → 200, stop retrying. A retry cannot fix
 *       an overpayment, and repeated deliveries would each create work. The
 *       reconciliation sweep owns the follow-up.
 *     · NOT authenticated                  → 401, keep retrying. If the cause is our
 *       own misconfigured secret, those retries are what let a real payment through
 *       once it is fixed. Acknowledging would discard a genuine inflow permanently.
 */
import { processInboundCollection } from "../payments/engine.js";
import { createPaymentStore } from "../payments/store.js";
import type { RequestContext } from "../http/pipeline.js";
import type { RouteDefinition } from "../http/router.js";
import { type HttpResponse, json } from "../http/request.js";

export const providerWebhookRoute: RouteDefinition<RequestContext> = {
  method: "POST",
  path: "/v1/webhooks/provider",
  permission: null,
  publicReason:
    "The payment provider cannot hold a PulsePay API key. The delivery is authenticated " +
    "by the provider's own signature inside the engine, which fails closed. See gate 1.",
  /*
   * NO idempotency middleware.
   *
   * A provider does not send an X-Idempotency-Key, and requiring one would reject every
   * real delivery. Deduplication here is gate 2 — a unique constraint on the provider's
   * per-transaction id — which is stronger than the header scheme anyway because it
   * cannot be omitted by the caller.
   */
  async handler(context: RequestContext): Promise<HttpResponse> {
    const { deps, request } = context;

    /*
     * The raw bytes, not a re-serialisation.
     *
     * `rawBody` is part of `CollectRequest` precisely so this cannot silently become
     * `JSON.stringify(parsedBody)`, which is a different byte sequence and would fail
     * any HMAC scheme. `FLW-WEBHOOK-SIG` is still unconfirmed, so the scheme may yet
     * turn out to need them.
     */
    const rawBody = request.rawBody.toString("utf8");

    let parsedBody: unknown = {};
    try {
      parsedBody = rawBody.length > 0 ? JSON.parse(rawBody) : {};
    } catch {
      /*
       * Unparseable body. Answered 400 and NOT persisted.
       *
       * A body we cannot parse carries no provider transaction id, so it cannot be
       * deduplicated — and storing every unparseable POST to a public endpoint is a way
       * to be filled with junk by anyone who finds the URL. The provider will retry; if
       * they genuinely send malformed JSON, the sweep finds the inflow from their own
       * transaction list.
       */
      return json(400, {
        error: {
          code: "validation_error",
          message: "The delivery body is not valid JSON.",
          retryable: false,
        },
      });
    }

    const store = createPaymentStore(deps.db, {
      // Attributed to the system: no human and no API key caused this transition.
      actor: { actorType: "system", actorId: null },
    });

    const result = await processInboundCollection(
      { provider: deps.provider, store, environment: deps.environment },
      {
        headers: request.headers,
        rawBody,
        parsedBody,
      },
    );

    if (!result.acknowledge) {
      // 401 keeps the provider retrying. See the header comment.
      return json(401, {
        error: {
          code: "authentication_error",
          message: "The delivery could not be authenticated.",
          retryable: true,
        },
      });
    }

    /*
     * The provider's own required acknowledgement shape, asked of the adapter rather
     * than hard-coded. What a provider needs back is provider knowledge, and this route
     * is not allowed to have any.
     */
    return json(200, deps.provider.acknowledgeWebhook(), {
      // Not part of the provider contract; present so an operator reading an access log
      // or a provider's delivery history can see what we concluded without a join.
      "x-collect-outcome": result.outcome.kind,
    });
  },
};

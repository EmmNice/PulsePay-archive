/**
 * Diagnostics.
 *
 * Two endpoints because they answer different questions for different audiences.
 *
 *   · `/v1/health`  — is this process up? For a load balancer. Cheap, no dependencies,
 *                     and deliberately says almost nothing.
 *   · `/v1/ready`   — is this deployment able to do its job? For an operator. Reports
 *                     the provider's configuration state, which is how somebody
 *                     discovers that `COLLECT_FLW_MERCHANT_STRUCTURE` is unset without
 *                     first having a payment fail.
 *
 * NEITHER DISCLOSES WHETHER A SECRET IS MERELY PRESENT
 *
 *   Both are unauthenticated, so `configured: true/false` is the most that may be said.
 *   Reporting which variables are missing would tell an unauthenticated caller exactly
 *   which credential to look for, and reporting a key's prefix or last four characters
 *   would be worse. The named-variable detail belongs in the authenticated admin view.
 */
import { type RequestContext, ok } from "../http/pipeline.js";
import type { RouteDefinition } from "../http/router.js";

export const healthRoute: RouteDefinition<RequestContext> = {
  method: "GET",
  path: "/v1/health",
  permission: null,
  publicReason:
    "A load balancer cannot hold a credential. Returns liveness only and reads no " +
    "dependency, so it cannot be used to probe internal state.",
  async handler() {
    return ok({ status: "ok" });
  },
};

export const readinessRoute: RouteDefinition<RequestContext> = {
  method: "GET",
  path: "/v1/ready",
  permission: null,
  publicReason:
    "Deployment orchestration cannot hold a credential. Reports only whether the " +
    "provider is configured and reachable — never which variable is missing, which " +
    "would tell an unauthenticated caller what to go looking for.",
  async handler(context) {
    const health = await context.deps.provider.health();
    return ok({
      status: health.configured && health.reachable ? "ready" : "degraded",
      environment: context.deps.environment,
      provider: {
        // The provider NAME is not a secret and is useful when diagnosing which adapter
        // a deployment loaded.
        name: health.provider,
        configured: health.configured,
        reachable: health.reachable,
      },
      /*
       * The capability set, which is safe to publish and genuinely useful: an
       * integrator can see that bank transfer is available and refunds are not, without
       * discovering it from a 501 in production.
       */
      capabilities: [...context.deps.provider.capabilities()].sort(),
    });
  },
};

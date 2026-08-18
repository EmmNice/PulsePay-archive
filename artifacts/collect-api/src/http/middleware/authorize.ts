/**
 * Tenant scope and authorization.
 *
 * Two stages that read as one concern and are kept separate because they answer
 * different questions and produce different responses.
 *
 *   · TENANT SCOPE binds the merchant and environment the work belongs to. It is the
 *     value every repository call is made under, and getting it wrong is a data-leak
 *     class of bug rather than a permission one.
 *
 *   · AUTHORIZE checks the route's declared permission. It never appears inside a
 *     handler, because a check written in a handler is a check the next handler can
 *     forget — and the failure mode of forgetting is an open endpoint that looks fine.
 */
import { AuthorizationError, authorize, loadRoleMatrix } from "../../rbac/permissions.js";
import { authorizeStaff } from "../../rbac/staffPermissions.js";
import { errors } from "../errors.js";
import type { Middleware, Next, RequestContext } from "../pipeline.js";

/**
 * Bind the tenant.
 *
 * The environment comes from the ACTOR, never from a request header or body. A caller
 * able to name their own environment could ask a sandbox key to operate on production
 * rows; the key's own prefix decided this at authentication and nothing later may
 * revise it.
 */
export const tenantScope: Middleware = {
  name: "tenantScope",
  async run(context: RequestContext, next: Next) {
    if (!context.actor) return next(context);

    /*
     * PLATFORM STAFF GET NO TENANT, AND THAT IS THE POINT.
     *
     * A staff member belongs to no merchant, so there is no honest value to bind
     * here. Leaving `context.tenant` null is not an omission — it is what makes
     * `requireActor` throw if a merchant handler is ever reached by a staff
     * request, so the failure is a 500 naming a misconfigured pipeline rather
     * than a query that quietly runs against whichever business id was lying
     * around.
     *
     * Environment is skipped for the same reason: staff are not scoped to one.
     * Admin endpoints that read environment-scoped data take an explicit
     * `environment` parameter, so the choice is visible in the request rather
     * than inherited from a credential that never had one.
     */
    if (context.actor.kind === "platform_staff") return next(context);

    const { actor, deps, request } = context;

    /*
     * The deployment and the actor must agree.
     *
     * `verifyApiKey` already rejects a key whose environment differs from the
     * deployment's, so reaching here with a mismatch means something upstream changed.
     * Asserting again is cheap and turns a silent cross-environment write into a
     * refusal — this is the boundary that row-level security depends on being correct.
     */
    if (actor.environment !== deps.environment) {
      throw errors.environmentMismatch(
        `This credential is for the ${actor.environment} environment but this deployment ` +
          `serves ${deps.environment}.`,
      );
    }

    /*
     * A header may not choose the environment. Rejected rather than ignored: a caller
     * who sends it believes it took effect, and silently ignoring it means they think
     * they are testing against sandbox while writing to production data.
     */
    const requested = request.headers["x-collect-environment"];
    if (requested !== undefined) {
      const value = Array.isArray(requested) ? requested[0] : requested;
      if (value && value !== actor.environment) {
        throw errors.environmentMismatch(
          "The environment is determined by the credential, not by a header. " +
            `This credential is for ${actor.environment}.`,
        );
      }
    }

    return next({
      ...context,
      tenant: { businessId: actor.businessId, environment: actor.environment },
    });
  },
};

export const authorizeRequest: Middleware = {
  name: "authorize",
  async run(context: RequestContext, next: Next) {
    const { route, actor, deps } = context;

    /*
     * ADMIN ROUTES, CHECKED FIRST AND CHECKED SEPARATELY.
     *
     * A merchant credential must not reach platform tooling. That is not a
     * hypothetical: a merchant API key is a bearer token held by a third party's
     * server, and an admin endpoint that accepted one would hand platform-wide
     * read access to whoever holds it. So the actor's KIND is checked before its
     * permissions — being insufficiently privileged and being the wrong sort of
     * caller entirely are different failures and only one of them is worth
     * explaining.
     */
    if (route.staffPermission) {
      if (!actor) {
        throw errors.authentication("This endpoint requires a staff session.");
      }
      if (actor.kind !== "platform_staff") {
        throw errors.authorization(
          "This endpoint is for PulsePay staff. A merchant session or API key cannot be " +
            "used to reach platform administration.",
        );
      }

      const decision = authorizeStaff(actor, route.staffPermission);
      if (!decision.allowed) {
        // `mfa_required` gets its own code so the console prompts for the second
        // factor rather than showing "permission denied" to somebody who holds the
        // permission and simply has not finished signing in.
        throw decision.reason === "mfa_required"
          ? errors.mfaRequired(decision.message)
          : errors.authorization(decision.message);
      }

      return next(context);
    }

    if (route.permission === null) return next(context);

    if (!actor) {
      // Unreachable if the pipeline is assembled correctly: authentication runs first
      // and throws for a permissioned route with no credential. Kept as a refusal
      // rather than an assertion so a reordering bug fails closed.
      throw errors.authentication("No API key or session was provided.");
    }

    const matrix = await loadRoleMatrix(deps.db);
    const decision = authorize(actor, route.permission, matrix);

    if (!decision.allowed) {
      throw translate(decision.error);
    }

    return next({ ...context, matrix });
  },
};

/**
 * Map an authorization failure onto the taxonomy.
 *
 * The three causes need different handling, which is why `authorize` returns a reason
 * rather than a boolean:
 *
 *   · `mfa_required` is a 403 with its own code, so the dashboard prompts for the
 *     second factor instead of showing "permission denied" to somebody who has the
 *     permission and simply has not finished signing in.
 *   · `insufficient_scope` names the scope, because an integrator can fix that
 *     themselves in one step and a vague denial costs them a support round trip.
 *   · `insufficient_role` is a genuine denial.
 */
function translate(error: AuthorizationError) {
  switch (error.reason) {
    case "mfa_required":
      return errors.mfaRequired(error.message);
    case "insufficient_scope":
      return errors.authorization(error.message);
    default:
      return errors.authorization(error.message);
  }
}

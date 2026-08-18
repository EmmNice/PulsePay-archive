/**
 * THE PIPELINE ORDER.
 *
 * One literal list, in the sequence documented in `ARCHITECTURE.md` §7.2. A test
 * asserts these names in this order, so a reordering is a deliberate change to a
 * failing test rather than a subtle behaviour change nobody notices.
 *
 * The order is not arbitrary and each adjacency was chosen:
 *
 *   transport BEFORE authenticate   a credential over plaintext is already disclosed;
 *                                   refuse without reading it, and without a lookup
 *                                   that would confirm to an observer it was valid
 *   authenticate BEFORE tenantScope the actor is where the merchant and environment
 *                                   come from
 *   tenantScope BEFORE authorize    an environment mismatch is a different answer from
 *                                   a permission denial, and the more specific one
 *   authorize BEFORE rateLimit      an unauthorized caller must not be able to consume
 *                                   a merchant's rate budget
 *   rateLimit BEFORE idempotency    a flood must not create idempotency rows
 *   idempotency BEFORE validate     a replay returns the stored response without
 *                                   re-running validation whose rules may since have
 *                                   changed — the caller must get what they got before
 */
import type { HttpSettings } from "../../config/http.js";
import type { Middleware } from "../pipeline.js";
import { authenticate } from "./authenticate.js";
import { authorizeRequest, tenantScope } from "./authorize.js";
import { idempotency } from "./idempotency.js";
import { rateLimit } from "./rateLimit.js";
import { transportSecurity } from "./transport.js";
import { validate } from "./validate.js";

export { authenticate } from "./authenticate.js";
export { authorizeRequest, tenantScope } from "./authorize.js";
export { idempotency, IDEMPOTENCY_HEADER } from "./idempotency.js";
export { memoryRateLimiter, rateLimit } from "./rateLimit.js";
export { transportSecurity } from "./transport.js";
export { schemasFor, validate, withSchemas, type RouteSchemas } from "./validate.js";

/** The names, in order. Asserted by `pipeline.test.ts`. */
export const PIPELINE_ORDER = [
  "transport",
  "authenticate",
  "tenantScope",
  "authorize",
  "rateLimit",
  "idempotency",
  "validate",
] as const;

export function buildPipeline(settings: HttpSettings): readonly Middleware[] {
  const stages: readonly Middleware[] = [
    transportSecurity(settings),
    authenticate,
    tenantScope,
    authorizeRequest,
    rateLimit,
    idempotency,
    validate,
  ];

  /*
   * Checked at construction, not merely tested.
   *
   * The declared order and the assembled one must agree, and this catches a stage added
   * to the array without being added to the documented list — which is the shape of
   * "somebody inserted a middleware and nobody noticed where".
   */
  const assembled = stages.map((stage) => stage.name);
  if (assembled.join(",") !== PIPELINE_ORDER.join(",")) {
    throw new Error(
      `The assembled pipeline does not match PIPELINE_ORDER.\n` +
        `  declared: ${PIPELINE_ORDER.join(" → ")}\n` +
        `  assembled: ${assembled.join(" → ")}`,
    );
  }
  return stages;
}

/**
 * Validation at the edge.
 *
 * A route declares a zod schema; the handler receives parsed, typed input and never
 * an `unknown`. The point is not tidiness — it is that a handler which validates its
 * own input is a handler that can forget to, and the forgetting is invisible because
 * the happy path still works.
 *
 * `.strict()` IS THE DEFAULT HERE, and it is load-bearing rather than pedantic. An
 * unknown key on a payment request is far more likely a typo — `ammount`, `curency`,
 * `refrence` — than a caller sending something they know we ignore. Silently dropping
 * it means a merchant creates a payment for the wrong amount, or with no reference, and
 * finds out at reconciliation. A 400 naming the unexpected field costs one round trip.
 */
import { ZodError, type ZodType } from "zod";
import { errors } from "../errors.js";
import type { Middleware, Next, RequestContext } from "../pipeline.js";
import { parseJsonBody } from "../request.js";

/** Route-level schemas. Attached to the route table, not to the handler. */
export interface RouteSchemas {
  readonly body?: ZodType;
  readonly query?: ZodType;
}

const schemas = new WeakMap<object, RouteSchemas>();

/** Associate schemas with a route definition. */
export function withSchemas<T extends object>(route: T, routeSchemas: RouteSchemas): T {
  schemas.set(route, routeSchemas);
  return route;
}

export function schemasFor(route: object): RouteSchemas | undefined {
  return schemas.get(route);
}

export const validate: Middleware = {
  name: "validate",
  async run(context: RequestContext, next: Next) {
    const routeSchemas = schemasFor(context.route);
    if (!routeSchemas) {
      // No schema declared. The body is still parsed if one was sent, so a handler
      // reading `context.body` behaves consistently whether or not a schema exists.
      const body = context.body === undefined ? parseJsonBody(context.request) : context.body;
      return next({ ...context, body });
    }

    let body = context.body;
    if (routeSchemas.body) {
      // May already be parsed by the idempotency stage, which needs it to fingerprint.
      const raw = body === undefined ? parseJsonBody(context.request) : body;
      body = parse(routeSchemas.body, raw, "body");
    }

    if (routeSchemas.query) {
      parse(routeSchemas.query, Object.fromEntries(context.request.query), "query");
    }

    return next({ ...context, body });
  },
};

/**
 * Run a schema and convert a failure into the taxonomy.
 *
 * The issues are flattened into `details.fields` so a client can render per-field
 * errors. zod's own message strings are used, but the `received` values are NOT
 * included: on this API the rejected value can be a card number or an amount, and
 * echoing it puts it in the response body and in whatever logs that response.
 */
function parse<T>(schema: ZodType<T>, value: unknown, location: "body" | "query"): T {
  try {
    return schema.parse(value);
  } catch (thrown) {
    if (!(thrown instanceof ZodError)) throw thrown;
    const fields = thrown.issues.map((issue) => ({
      path: issue.path.length > 0 ? issue.path.join(".") : location,
      code: issue.code,
      message: issue.message,
    }));
    throw errors.validation(
      `The request ${location} is not valid.`,
      // A cap, so a hostile body of ten thousand bad fields cannot make our own error
      // response the largest thing we send.
      { fields: fields.slice(0, 20), ...(fields.length > 20 ? { truncated: true } : {}) },
    );
  }
}

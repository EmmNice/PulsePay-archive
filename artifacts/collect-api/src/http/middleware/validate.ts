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
 * A zod message with the REJECTED VALUE removed.
 *
 * This function exists because the intent below was not actually being met. Not
 * including `issue.received` is necessary but not sufficient: zod embeds the rejected
 * value inside `issue.message` itself for several issue codes — an enum failure reads
 * `Invalid enum value. Expected 'low' | 'high', received '<img src=x onerror=…>'`. So
 * simply forwarding `issue.message` reflected attacker-controlled input straight back
 * into the response body, and into whatever logs that response, while the comment
 * claimed otherwise.
 *
 * It is not an XSS vector on its own — the response is JSON with `nosniff` and a
 * `default-src 'none'` policy — but on a payments API the rejected value can be a card
 * number or an amount, and reflecting it is exactly what this code set out not to do.
 */
function safeMessage(issue: { readonly code: string; readonly message: string }): string {
  /*
   * An enum failure is told by its OPTIONS, which are ours and safe to state, rather
   * than by what arrived. This is also the more useful message: an integrator needs to
   * know what is permitted, not to be shown their own typo.
   */
  const options = (issue as { readonly options?: readonly unknown[] }).options;
  if (options && options.length > 0) {
    return `Expected one of: ${options.map((option) => String(option)).join(", ")}.`;
  }

  /*
   * Backstop for every other code. zod's convention is `…, received X`, so truncating
   * there keeps the useful half ("Expected string.") and drops the reflected half. Applied
   * generally rather than per code, so a zod upgrade that adds a message of this shape is
   * covered without anyone noticing it needed to be.
   */
  const marker = issue.message.indexOf(", received");
  return marker === -1 ? issue.message : `${issue.message.slice(0, marker)}.`;
}

/**
 * Run a schema and convert a failure into the taxonomy.
 *
 * The issues are flattened into `details.fields` so a client can render per-field
 * errors. The rejected values are NOT included — neither via `issue.received` nor
 * embedded in a message; see `safeMessage`.
 */
function parse<T>(schema: ZodType<T>, value: unknown, location: "body" | "query"): T {
  try {
    return schema.parse(value);
  } catch (thrown) {
    if (!(thrown instanceof ZodError)) throw thrown;
    const fields = thrown.issues.map((issue) => ({
      path: issue.path.length > 0 ? issue.path.join(".") : location,
      code: issue.code,
      message: safeMessage(issue),
    }));
    throw errors.validation(
      `The request ${location} is not valid.`,
      // A cap, so a hostile body of ten thousand bad fields cannot make our own error
      // response the largest thing we send.
      { fields: fields.slice(0, 20), ...(fields.length > 20 ? { truncated: true } : {}) },
    );
  }
}

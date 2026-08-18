/**
 * The request pipeline.
 *
 * The middleware order IS the security boundary, so it lives here as one literal list
 * that a reviewer reads top to bottom and a test asserts the order of. It is not
 * assembled from `app.use()` calls whose effective sequence depends on import order.
 *
 * ORDER, AND WHY EACH STAGE IS WHERE IT IS
 *
 *   1. transport      HTTPS and the environment guard. Before anything reads a
 *                     credential, because a credential sent over plaintext is already
 *                     compromised and the only useful response is to refuse.
 *   2. authenticate   API key or session → `Actor`. Nothing downstream sees a request
 *                     without one, except a route that declared itself public.
 *   3. tenantScope    Bind the merchant and environment. After authentication because
 *                     the actor is where they come from; before authorization because
 *                     a scope mismatch is a different answer from a permission denial.
 *   4. authorize      The route's declared permission. Never inside a handler.
 *   5. rateLimit      After identity, so the limit is per key rather than per IP —
 *                     one merchant's traffic cannot exhaust another's budget.
 *   6. idempotency    Before validation, so a replay returns the stored response
 *                     without re-running validation whose rules may have changed.
 *   7. validate       Zod at the edge. The handler receives parsed, typed input.
 *
 * Every stage fails closed: it either returns a response or calls `next`. There is no
 * stage that can be skipped by omission, because the list is the pipeline.
 *
 * WHY THE CONTEXT IS IMMUTABLE
 *
 *   Each stage passes a NEW context to `next` rather than mutating one. A mutable
 *   context means a later stage can silently depend on an earlier one having run, and
 *   the type system says nothing. Here `actor` is `Actor | null` until
 *   `requireActor` narrows it, so a handler that needs an actor cannot compile without
 *   asking for one.
 */
import type { CollectDatabase } from "../db/client.js";
import type { CollectionProvider } from "../providers/CollectionProvider.js";
import type { AppEnvironment, DataEnvironment } from "../config/env.js";
import type { Actor, PlatformStaffActor, RoleMatrix } from "../rbac/permissions.js";
import { ApiError, errors } from "./errors.js";
import type { HandlerContext, RouteDefinition, Router } from "./router.js";
import { type CollectRequest, type HttpResponse, json } from "./request.js";
import { recordApiLog } from "./apiLog.js";

/** Everything the pipeline and handlers need from the outside world. */
export interface AppDeps {
  readonly db: CollectDatabase;
  /** Always behind the interface. No route may import an adapter. */
  readonly provider: CollectionProvider;
  readonly environment: DataEnvironment;
  readonly appEnvironment: AppEnvironment;
  readonly apiKeyPepper: string;
  /**
   * AES-256 key for data at rest, from COLLECT_ENCRYPTION_KEY.
   *
   * `null` when unconfigured, which is a legitimate state in development: routes that
   * need it (MFA) fail with a named error rather than the process refusing to boot, the
   * same posture as the unconfigured provider.
   */
  readonly encryptionKey: Buffer | null;
  /** Injected so tests control time rather than sleeping. */
  readonly now: () => Date;
  readonly rateLimiter: RateLimiter;
  /**
   * Per-IP limiter for the unauthenticated auth endpoints.
   *
   * Separate from `rateLimiter` because it is keyed on the IP rather than a credential —
   * there is none yet on a login — and typically has a stricter budget.
   */
  readonly authRateLimiter: RateLimiter;
  /**
   * Whether to write an `api_logs` access row per request.
   *
   * On in production for the request audit trail; off by default under test so the 900+
   * existing behavioural tests are not each also asserting a log write. A dedicated test
   * turns it on to prove the writer.
   */
  readonly requestLog: boolean;
  /** Best-effort work that must not delay a response. Awaitable at shutdown. */
  readonly background: BackgroundTasks;
  /** Attributes for the session cookie, decided once at boot from the environment. */
  readonly cookie: { readonly secure: boolean; readonly sameSite: "lax" | "none" };
  /**
   * Where an unrecognised failure goes.
   *
   * A 500 that logs nothing is an outage nobody can diagnose: the response body is
   * deliberately generic — a driver error quotes SQL and connection details — so if the
   * original is not reported here, it exists nowhere. The request id ties the log line
   * to the response the caller received.
   */
  readonly onInternalError: (error: unknown, request: CollectRequest) => void;
}

export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly retryAfterSeconds: number;
}

export interface RateLimiter {
  consume(key: string, now: Date): RateLimitDecision;
}

/**
 * Work that must happen but must not delay the response.
 *
 * `last_used_at` on an API key is the motivating case: an UPDATE on every authenticated
 * request would add latency to every call for a field nothing depends on being current,
 * and its failure must never fail a payment.
 *
 * TRACKED RATHER THAN FLOATING, and that distinction was learned the hard way. The
 * first version was a bare `void promise`, which meant the process held an in-flight
 * database write nobody was waiting on — the test suite hung at teardown because
 * closing the connection raced a write still using it, and a production shutdown would
 * have dropped the write silently for the same reason.
 *
 * `drain()` gives a caller a way to wait: tests await it before closing, and a process
 * awaits it on SIGTERM.
 */
export interface BackgroundTasks {
  run(task: () => Promise<unknown>): void;
  drain(): Promise<void>;
}

export function backgroundTasks(onError?: (error: unknown) => void): BackgroundTasks {
  const pending = new Set<Promise<unknown>>();
  return {
    run(task) {
      const promise = task()
        .catch((error: unknown) => {
          // Swallowed on purpose: this work is best-effort by definition. Reported through
          // the hook so it is observable rather than invisible.
          onError?.(error);
        })
        .finally(() => {
          pending.delete(promise);
        });
      pending.add(promise);
    },
    async drain() {
      // Looped because a task may enqueue another. Bounded by the tasks themselves, all
      // of which are single writes.
      while (pending.size > 0) await Promise.all([...pending]);
    },
  };
}

/** The merchant and environment this unit of work belongs to. */
export interface TenantTarget {
  readonly businessId: number;
  readonly environment: DataEnvironment;
}

export interface RequestContext extends HandlerContext {
  readonly deps: AppDeps;
  readonly route: RouteDefinition<RequestContext>;
  readonly actor: Actor | null;
  readonly tenant: TenantTarget | null;
  readonly matrix: RoleMatrix | null;
  /** Populated by the validation stage from the route's schema. */
  readonly body: unknown;
}

export type Next = (context: RequestContext) => Promise<HttpResponse>;

export interface Middleware {
  readonly name: string;
  run(context: RequestContext, next: Next): Promise<HttpResponse>;
}

/**
 * Narrow a context that must have an authenticated actor.
 *
 * A handler on a permissioned route calls this instead of asserting non-null. It
 * throws rather than returning null because reaching it with no actor means the
 * pipeline was assembled wrongly, and that is a defect rather than a client error.
 */
export function requireActor(context: RequestContext): {
  readonly actor: Actor;
  readonly tenant: TenantTarget;
} {
  if (!context.actor || !context.tenant) {
    throw errors.internal(
      "A handler requiring an actor was reached without one. The pipeline is misconfigured.",
    );
  }
  return { actor: context.actor, tenant: context.tenant };
}

/**
 * Narrow a context that must have an authenticated MEMBER OF STAFF.
 *
 * A separate helper from `requireActor`, and not a variant of it, because the two
 * narrow to incompatible shapes. `requireActor` also demands a `tenant`, which a
 * staff request deliberately never has — so an admin handler calling it would get a
 * 500 rather than the actor it wanted, and an admin handler that "fixed" that by
 * loosening `requireActor` would silently let merchant handlers run without a
 * tenant. Two helpers, each with one job.
 *
 * Reaching this without a staff actor means the route declared no
 * `staffPermission`, because the authorize stage refuses any other actor kind for
 * one that does. That is a wiring defect, so it throws rather than returning null.
 */
export function requireStaffActor(context: RequestContext): PlatformStaffActor {
  if (context.actor?.kind !== "platform_staff") {
    throw errors.internal(
      "An admin handler was reached without a staff actor. The route is missing a " +
        "staffPermission declaration.",
    );
  }
  return context.actor;
}

/**
 * Headers applied to every response, including error responses.
 *
 * `no-store` matters more here than on a typical API: responses contain payment
 * amounts and customer details, and a shared cache or a browser's disk cache holding
 * them is a disclosure nobody audits.
 */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "cache-control": "no-store",
  "content-type": "application/json; charset=utf-8",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  // No route serves HTML, so nothing legitimate needs to be framed or to load a script.
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "x-frame-options": "DENY",
};

/**
 * Run the pipeline for one request.
 *
 * The router is consulted first, because the route's declarations — its permission,
 * its idempotency scope, its schema — are what several stages read. A request that
 * matches nothing never enters the pipeline at all.
 */
export async function handleRequest(
  router: Router<RequestContext>,
  middleware: readonly Middleware[],
  deps: AppDeps,
  request: CollectRequest,
): Promise<HttpResponse> {
  const startedAt = deps.now();
  // The most-decorated context the pipeline reached, captured for the access log. Null
  // until a request matches a route and enters the pipeline.
  let observed: RequestContext | null = null;
  try {
    const matched = router.match(request.method, request.path);

    /*
     * A CORS preflight is answered before routing, and it has to be.
     *
     * No route declares an OPTIONS method — declaring one per route would be noise — so
     * the router correctly answers `method_not_allowed`. Returning that 405 to a browser
     * fails the preflight and breaks every frontend, which is how this was found: the
     * transport middleware handled OPTIONS perfectly and never got the chance, because
     * routing runs first.
     *
     * The path must still MATCH something. Answering a preflight for a path we do not
     * serve would tell a browser it may proceed to a request that then 404s, and would
     * advertise our CORS policy on endpoints that do not exist.
     */
    if (request.method === "OPTIONS" && matched.kind === "method_not_allowed") {
      const preflight: RequestContext = {
        request,
        params: {},
        deps,
        // A synthetic route so the transport stage has something well-formed to read. It
        // is never reached, because that stage returns before calling `next`.
        route: {
          method: "OPTIONS",
          path: request.path,
          permission: null,
          publicReason: "A CORS preflight carries no credential by specification.",
          handler: async () => ({ status: 204, headers: {}, body: undefined }),
        },
        actor: null,
        tenant: null,
        matrix: null,
        body: undefined,
      };
      const transport = middleware.find((stage) => stage.name === "transport");
      if (transport) {
        return withStandardHeaders(
          request,
          await transport.run(preflight, async () => ({ status: 204, headers: {}, body: undefined })),
        );
      }
    }

    if (matched.kind === "rejected") {
      // A hostile path. Answered as a validation error and never routed, so no handler
      // is ever given a parameter that changed the shape of the path.
      return respondWithError(request, errors.validation(matched.reason));
    }
    if (matched.kind === "not_found") {
      return respondWithError(request, errors.notFound("Endpoint"));
    }
    if (matched.kind === "method_not_allowed") {
      return {
        status: 405,
        headers: { ...SECURITY_HEADERS, allow: matched.allowed.join(", ") },
        body: {
          error: {
            code: "not_found",
            message: `${request.method} is not supported on this endpoint.`,
            retryable: false,
          },
        },
      };
    }

    const initial: RequestContext = {
      request,
      params: matched.match.params,
      deps,
      route: matched.match.route,
      actor: null,
      tenant: null,
      matrix: null,
      body: undefined,
    };
    observed = initial;

    // Built back to front so the first middleware in the list runs first. The innermost
    // wrapper captures the context the handler saw — the one carrying the resolved actor
    // and tenant — for the access log, without mutating anything upstream.
    let chain: Next = async (context) => {
      observed = context;
      return context.route.handler(context);
    };
    for (let index = middleware.length - 1; index >= 0; index -= 1) {
      const stage = middleware[index]!;
      const downstream = chain;
      chain = (context) => stage.run(context, downstream);
    }

    const response = withStandardHeaders(request, await chain(initial));
    recordApiLog(deps, request, observed, response, startedAt);
    return response;
  } catch (thrown) {
    // Anything that is not already an ApiError is a defect on our side, and the only
    // record of it will be this call.
    if (!(thrown instanceof ApiError)) deps.onInternalError(thrown, request);
    const response = respondWithError(request, thrown);
    // Log the failure too — a rejected request (401/403/429/500) is exactly what an
    // incident review needs. `observed` is null only for a request that never matched a
    // route, which has no context to log against.
    if (observed) recordApiLog(deps, request, observed, response, startedAt);
    return response;
  }
}

function withStandardHeaders(request: CollectRequest, response: HttpResponse): HttpResponse {
  return {
    ...response,
    headers: {
      ...SECURITY_HEADERS,
      "x-request-id": request.requestId,
      // Route headers last so a route may legitimately override, e.g. `allow` or
      // `retry-after`. The security headers are not among the ones routes set.
      ...response.headers,
    },
  };
}

/**
 * Turn anything thrown into a response.
 *
 * An unrecognised throw becomes a generic 500 with the original returned separately
 * for logging, never folded into the message: a stack trace or a driver error string
 * in a response body is an information disclosure, and driver errors here quote SQL
 * and connection details.
 */
export function respondWithError(request: CollectRequest, thrown: unknown): HttpResponse {
  const apiError = thrown instanceof ApiError ? thrown : errors.internal();
  const headers: Record<string, string> = {
    ...SECURITY_HEADERS,
    "x-request-id": request.requestId,
  };
  if (apiError.code === "rate_limited") {
    const retryAfter = apiError.details?.retryAfterSeconds;
    if (typeof retryAfter === "number") headers["retry-after"] = String(retryAfter);
  }
  if (apiError.code === "authentication_error") {
    headers["www-authenticate"] = 'Bearer realm="PulsePay Collect"';
  }
  return { status: apiError.status, headers, body: apiError.toResponse() };
}

/** A JSON response with the standard headers. For handlers. */
export const ok = (body: unknown) => json(200, body);
export const created = (body: unknown) => json(201, body);

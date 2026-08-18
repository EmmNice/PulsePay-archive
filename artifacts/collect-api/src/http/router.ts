/**
 * The router. Deliberately the least clever component in the codebase.
 *
 * Exact segment matching with `:name` placeholders. No wildcards, no regular
 * expressions, no optional segments, no nested mounting. That is a limitation chosen
 * on purpose: a hand-written router's failure mode is a path-matching bug, and every
 * feature added to the matcher is another way for a request to reach a handler its
 * author did not expect.
 *
 * The specific attacks this shape forecloses:
 *
 *   · `%2F` in a parameter cannot create a segment, because the path is split BEFORE
 *     any decoding. `/v1/payments/a%2F..%2Fb` is one parameter containing a slash,
 *     which is then rejected outright rather than silently traversing.
 *   · `..` cannot appear in a parameter, so no route can be tricked into resolving a
 *     path relative to another.
 *   · A double slash is not an empty segment that matches a placeholder.
 *
 * Route declarations carry their required permission, so authorization is part of the
 * table rather than something a handler remembers to check.
 */
import type { Permission } from "../rbac/permissions.js";
import type { StaffPermission } from "../rbac/staffPermissions.js";
import type { CollectRequest, HttpMethod, HttpResponse } from "./request.js";

/** Everything a handler is given. Built by the pipeline, never by a handler. */
export interface HandlerContext {
  readonly request: CollectRequest;
  readonly params: Readonly<Record<string, string>>;
}

export type Handler<C extends HandlerContext = HandlerContext> = (
  context: C,
) => Promise<HttpResponse>;

export interface RouteDefinition<C extends HandlerContext = HandlerContext> {
  readonly method: HttpMethod;
  /** e.g. `/v1/payments/:paymentId`. Placeholders are single segments. */
  readonly path: string;
  /**
   * The permission a caller must hold.
   *
   * `null` means the route is reachable unauthenticated, and every such route must
   * carry a `publicReason`. Making the exemption say why keeps "public" from being
   * the value somebody reaches for when authentication is inconvenient — and a test
   * asserts the full list of public routes, so adding one is a visible decision.
   */
  readonly permission: Permission | null;
  /**
   * The ADMIN permission a member of PulsePay staff must hold.
   *
   * A separate field from `permission`, not a widening of it, because the two are
   * checked against different matrices and satisfied by different actors. Keeping
   * them apart means a route cannot accidentally accept either — an admin endpoint
   * declares `staffPermission` and `permission: null`, and the authorize stage then
   * requires a staff actor and refuses a merchant one.
   *
   * A route declaring this is NOT public despite `permission` being null, which is
   * why `add()` treats it as a third guard rather than requiring a `publicReason`.
   */
  readonly staffPermission?: StaffPermission;
  readonly publicReason?: string;
  /**
   * Whether the route requires an `X-Idempotency-Key`.
   *
   * Declared per route rather than inferred from the method. A POST that creates
   * nothing does not need one, and a caller forced to invent keys for reads learns to
   * generate them carelessly for the writes that matter.
   */
  readonly idempotency?: { readonly scope: string };
  readonly handler: Handler<C>;
}

export interface RouteMatch<C extends HandlerContext = HandlerContext> {
  readonly route: RouteDefinition<C>;
  readonly params: Readonly<Record<string, string>>;
}

export type MatchResult<C extends HandlerContext = HandlerContext> =
  | { readonly kind: "matched"; readonly match: RouteMatch<C> }
  /** The path exists but not for this method. Answered 405 with an Allow header. */
  | { readonly kind: "method_not_allowed"; readonly allowed: readonly HttpMethod[] }
  | { readonly kind: "not_found" }
  /** The path itself is malformed or hostile. Answered 400, never routed. */
  | { readonly kind: "rejected"; readonly reason: string };

/** Split a path into raw, still-encoded segments. */
function segmentsOf(path: string): string[] {
  return path.split("/").filter((segment) => segment.length > 0);
}

function isPlaceholder(segment: string): boolean {
  return segment.startsWith(":");
}

/**
 * Decode one parameter, refusing anything that would change the path's shape.
 *
 * Returns null on refusal. A percent-encoded slash or a traversal segment is not a
 * value we want to hand a handler with a warning comment — it is a request that
 * should never have been routed.
 */
function decodeParam(raw: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    // Malformed percent-encoding. `decodeURIComponent("%")` throws.
    return null;
  }
  if (decoded.includes("/") || decoded.includes("\\")) return null;
  if (decoded === "." || decoded === "..") return null;
  // A NUL byte truncates strings in several C-backed layers, including Postgres text
  // comparison in some drivers, so a value containing one is refused rather than
  // silently truncated somewhere further down.
  if (decoded.includes("\0")) return null;
  return decoded;
}

export class Router<C extends HandlerContext = HandlerContext> {
  private readonly routes: RouteDefinition<C>[] = [];

  constructor(routes: readonly RouteDefinition<C>[] = []) {
    for (const route of routes) this.add(route);
  }

  add(route: RouteDefinition<C>): this {
    if (!route.path.startsWith("/")) {
      throw new Error(`Route path must start with "/": received "${route.path}".`);
    }
    if (route.permission === null && !route.staffPermission && !route.publicReason) {
      // Refused at construction, so an unauthenticated route cannot exist without a
      // stated reason. This throws at import time, not at request time.
      throw new Error(
        `Route ${route.method} ${route.path} has no permission, no staffPermission and no ` +
          `publicReason. An unauthenticated route must say why it is unauthenticated.`,
      );
    }
    if (route.permission !== null && route.staffPermission) {
      /*
       * A route that declares both would be ambiguous about who may call it, and
       * the authorize stage checks `staffPermission` first — so the merchant
       * permission would be dead configuration that still reads as though it were
       * enforced. Refused at import time rather than resolved by precedence.
       */
      throw new Error(
        `Route ${route.method} ${route.path} declares both a merchant permission and a ` +
          `staffPermission. An endpoint belongs to one audience.`,
      );
    }
    const duplicate = this.routes.find(
      (existing) => existing.method === route.method && existing.path === route.path,
    );
    if (duplicate) {
      /*
       * Two routes on one method and path means one silently wins. Which one depends
       * on registration order, so the losing handler is dead code that looks live —
       * and if the two declare different permissions, the effective permission is
       * whichever was registered first.
       */
      throw new Error(`Route ${route.method} ${route.path} is already registered.`);
    }
    this.routes.push(route);
    return this;
  }

  all(): readonly RouteDefinition<C>[] {
    return this.routes;
  }

  match(method: HttpMethod, path: string): MatchResult<C> {
    const requestSegments = segmentsOf(path);

    // Reject a hostile path before any route is considered, so no handler ever sees one.
    for (const segment of requestSegments) {
      if (segment === "." || segment === "..") {
        return { kind: "rejected", reason: "The path contains a traversal segment." };
      }
    }

    const pathMatches: RouteDefinition<C>[] = [];

    for (const route of this.routes) {
      const routeSegments = segmentsOf(route.path);
      if (routeSegments.length !== requestSegments.length) continue;

      let matched = true;
      for (let index = 0; index < routeSegments.length; index += 1) {
        const expected = routeSegments[index]!;
        const actual = requestSegments[index]!;
        if (isPlaceholder(expected)) continue;
        // Literal segments are compared case-SENSITIVELY. `/v1/Payments` is a
        // different path from `/v1/payments`; treating them as one would mean two
        // spellings of every route, only one of which appears in the documentation.
        if (expected !== actual) {
          matched = false;
          break;
        }
      }
      if (matched) pathMatches.push(route);
    }

    if (pathMatches.length === 0) return { kind: "not_found" };

    const forMethod = pathMatches.find((route) => route.method === method);
    if (!forMethod) {
      return {
        kind: "method_not_allowed",
        allowed: [...new Set(pathMatches.map((route) => route.method))],
      };
    }

    const params: Record<string, string> = {};
    const routeSegments = segmentsOf(forMethod.path);
    for (let index = 0; index < routeSegments.length; index += 1) {
      const expected = routeSegments[index]!;
      if (!isPlaceholder(expected)) continue;
      const decoded = decodeParam(requestSegments[index]!);
      if (decoded === null) {
        return {
          kind: "rejected",
          reason: `The ${expected.slice(1)} path parameter is not a valid single path segment.`,
        };
      }
      if (decoded.length === 0) {
        return { kind: "rejected", reason: `The ${expected.slice(1)} path parameter is empty.` };
      }
      params[expected.slice(1)] = decoded;
    }

    return { kind: "matched", match: { route: forMethod, params } };
  }
}

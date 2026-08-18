/**
 * Router tests.
 *
 * A hand-written router's characteristic failure is a path-matching bug, so this file
 * is mostly hostile paths. If the router is going to be ours rather than a framework's,
 * these are the cases that justify the choice.
 */
import { describe, expect, it } from "vitest";
import { Router, type RouteDefinition } from "./router.js";
import { json, splitUrl } from "./request.js";

const handler = async () => json(200, { ok: true });

function router(): Router {
  return new Router([
    { method: "GET", path: "/v1/payments", permission: "payments:read", handler },
    { method: "POST", path: "/v1/payments", permission: "payments:write", handler },
    { method: "GET", path: "/v1/payments/:paymentId", permission: "payments:read", handler },
    {
      method: "GET",
      path: "/v1/payments/:paymentId/events/:eventId",
      permission: "payments:read",
      handler,
    },
    { method: "GET", path: "/v1/health", permission: null, publicReason: "Liveness.", handler },
  ]);
}

describe("matching", () => {
  it("matches a literal path", () => {
    const result = router().match("GET", "/v1/payments");
    expect(result.kind).toBe("matched");
  });

  it("extracts a single parameter", () => {
    const result = router().match("GET", "/v1/payments/pay_abc123");
    if (result.kind !== "matched") throw new Error("expected a match");
    expect(result.match.params).toEqual({ paymentId: "pay_abc123" });
  });

  it("extracts several parameters", () => {
    const result = router().match("GET", "/v1/payments/pay_1/events/evt_2");
    if (result.kind !== "matched") throw new Error("expected a match");
    expect(result.match.params).toEqual({ paymentId: "pay_1", eventId: "evt_2" });
  });

  it("does not let a parameter span segments", () => {
    // `:paymentId` is one segment. If it could span two, `/v1/payments/a/b` would match
    // the single-parameter route and the handler would receive "a/b" as an id.
    expect(router().match("GET", "/v1/payments/a/b").kind).toBe("not_found");
  });

  it("distinguishes methods on one path", () => {
    const result = router().match("POST", "/v1/payments");
    if (result.kind !== "matched") throw new Error("expected a match");
    expect(result.match.route.permission).toBe("payments:write");
  });

  it("answers 405 with the permitted methods rather than 404", () => {
    // A 404 for a path that exists sends an integrator looking for a typo in the URL
    // when the problem is the verb.
    const result = router().match("DELETE", "/v1/payments");
    if (result.kind !== "method_not_allowed") throw new Error("expected method_not_allowed");
    expect([...result.allowed].sort()).toEqual(["GET", "POST"]);
  });

  it("is case-sensitive on literal segments", () => {
    /*
     * `/v1/Payments` is a different path. Matching case-insensitively would give every
     * route a family of spellings, only one of which appears in the documentation — and
     * any per-path control written elsewhere (a WAF rule, a log filter) would apply to
     * one spelling and not the others.
     */
    expect(router().match("GET", "/v1/Payments").kind).toBe("not_found");
  });
});

describe("hostile paths", () => {
  it("rejects a traversal segment", () => {
    const result = router().match("GET", "/v1/payments/../health");
    expect(result.kind).toBe("rejected");
  });

  it("rejects a percent-encoded slash in a parameter", () => {
    /*
     * THE ONE THAT MATTERS MOST.
     *
     * The path is split BEFORE decoding, so `%2F` cannot create a segment — it stays
     * inside one parameter. It is then rejected rather than handed to a handler, because
     * an id containing a slash is not something any handler here should have to think
     * about, and one that interpolated it into a URL or a path would traverse.
     */
    const result = router().match("GET", "/v1/payments/a%2F..%2Fhealth");
    expect(result.kind).toBe("rejected");
  });

  it("rejects an encoded backslash too", () => {
    // Some layers normalise `\` to `/`. Refusing both means we do not depend on which.
    expect(router().match("GET", "/v1/payments/a%5Cb").kind).toBe("rejected");
  });

  it("rejects a percent-encoded traversal segment", () => {
    expect(router().match("GET", "/v1/payments/%2e%2e").kind).toBe("rejected");
  });

  it("rejects malformed percent-encoding instead of throwing", () => {
    /*
     * `decodeURIComponent("%")` throws a URIError. Unhandled, that would be a 500 on a
     * request an attacker fully controls — a trivially reachable crash, and one that
     * bypasses the error taxonomy.
     */
    const result = router().match("GET", "/v1/payments/%");
    expect(result.kind).toBe("rejected");
  });

  it("rejects a NUL byte in a parameter", () => {
    // A NUL truncates strings in several C-backed layers. Refusing beats being silently
    // truncated somewhere further down where the value has become a lookup key.
    expect(router().match("GET", "/v1/payments/abc%00def").kind).toBe("rejected");
  });

  it("does not let a double slash stand in for a parameter", () => {
    /*
     * `/v1/payments//events/evt_1` has an empty segment where an id should be. Empty
     * segments are filtered out, so the path has one fewer segment than the route and
     * simply does not match — rather than matching with an empty id, which downstream
     * becomes a query for every payment or for none depending on the repository.
     */
    expect(router().match("GET", "/v1/payments//events/evt_1").kind).toBe("not_found");
  });

  it("still accepts a parameter that merely looks odd", () => {
    // An encoded space decodes to a non-empty single segment, so it is a valid parameter
    // even though it will not match any real id. Refusing it here would be the router
    // making a decision that belongs to the repository.
    expect(router().match("GET", "/v1/payments/%20").kind).toBe("matched");
  });

  it("decodes an ordinary percent-encoded parameter", () => {
    // Refusing everything encoded would be safe and useless. A legitimately encoded id
    // must still work.
    const result = router().match("GET", "/v1/payments/pay%5Fabc");
    if (result.kind !== "matched") throw new Error("expected a match");
    expect(result.match.params.paymentId).toBe("pay_abc");
  });
});

describe("trailing slashes and query strings", () => {
  it("treats a trailing slash as the same route", () => {
    // Otherwise `/v1/payments/` 404s for a reason no caller can see, and every client
    // library has to know which form we want.
    expect(splitUrl("/v1/payments/").path).toBe("/v1/payments");
    expect(splitUrl("/v1/payments").path).toBe("/v1/payments");
  });

  it("keeps the root path as a single slash", () => {
    expect(splitUrl("/").path).toBe("/");
  });

  it("strips the query string from the path", () => {
    const { path, query } = splitUrl("/v1/payments?limit=10&status=pending");
    expect(path).toBe("/v1/payments");
    expect(query.get("limit")).toBe("10");
    expect(query.get("status")).toBe("pending");
  });

  it("takes the last value for a repeated query parameter", () => {
    // One value per key, so no handler has to consider the array case — and a caller
    // cannot smuggle a second value past a validator that only checked the first.
    expect(splitUrl("/v1/payments?limit=10&limit=999").query.get("limit")).toBe("999");
  });
});

describe("registration", () => {
  it("refuses a duplicate method and path", () => {
    /*
     * Two routes on one method and path means one silently wins, and which depends on
     * registration order. The loser is dead code that looks live — and if the two declare
     * different permissions, the effective permission is whichever registered first.
     */
    const table = router();
    expect(() =>
      table.add({ method: "GET", path: "/v1/payments", permission: "payments:read", handler }),
    ).toThrow(/already registered/);
  });

  it("refuses a public route with no stated reason", () => {
    /*
     * Enforced at construction, so it throws at import time rather than at request time.
     * "Public" should be a decision somebody argued once, not the value reached for when
     * authentication is inconvenient.
     */
    expect(() => new Router([{ method: "GET", path: "/v1/open", permission: null, handler }])).toThrow(
      /publicReason/,
    );
  });

  it("accepts a public route that says why", () => {
    expect(
      () =>
        new Router([
          {
            method: "GET",
            path: "/v1/open",
            permission: null,
            publicReason: "A load balancer cannot hold a credential.",
            handler,
          },
        ]),
    ).not.toThrow();
  });

  it("refuses a path that does not start with a slash", () => {
    expect(() =>
      new Router([
        { method: "GET", path: "v1/payments", permission: "payments:read", handler } as RouteDefinition,
      ]),
    ).toThrow(/must start with/);
  });
});

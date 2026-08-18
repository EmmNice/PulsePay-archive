/**
 * The API client's decisions, tested where they are made.
 *
 * Two things here are load-bearing and neither is obvious from reading the client:
 *
 *   · An empty filter must be OMITTED from the query, not sent blank. The API validates
 *     query parameters with a strict schema, so `?status=` is a 400 — an operator who
 *     cleared a filter box would get a validation error instead of the unfiltered list they
 *     asked for.
 *   · A 403 has two meanings, and they need different responses from the UI. "Finish signing
 *     in" and "your role cannot do this" sent to the same handler would tell an operator to
 *     request a permission they already hold.
 */
import { describe, expect, it } from "vitest";
import { ApiError, buildQuery } from "./api.js";

describe("buildQuery", () => {
  it("omits undefined and empty values rather than sending them blank", () => {
    expect(buildQuery({ status: "", cursor: undefined, q: "kano" })).toBe("?q=kano");
  });

  it("returns an empty string when every value is absent", () => {
    // Not "?", which some servers and proxies treat differently from no query at all.
    expect(buildQuery({ a: undefined, b: "" })).toBe("");
  });

  it("keeps a zero, which is a real value", () => {
    /*
     * The distinction that a naive falsy check gets wrong. `limit=0` is meaningless but
     * `cursor=0` being dropped silently would return page one while the caller believed
     * they had paged — and a filter like `attempts=0` is a legitimate query.
     */
    expect(buildQuery({ attempts: 0 })).toBe("?attempts=0");
  });

  it("keeps false, which is also a real value", () => {
    // `signatureVerified=false` is the filter that finds unverified inbound webhooks — the
    // most security-relevant list in the console.
    expect(buildQuery({ signatureVerified: false })).toBe("?signatureVerified=false");
  });

  it("encodes values that would otherwise break the query", () => {
    expect(buildQuery({ q: "a b&c=d" })).toBe("?q=a+b%26c%3Dd");
  });
});

describe("ApiError classification", () => {
  const error = (status: number, code: string, details?: Record<string, unknown>) =>
    new ApiError(status, { code, message: "m", details });

  it("treats 401 as unauthenticated", () => {
    expect(error(401, "authentication_error").isUnauthenticated).toBe(true);
    expect(error(403, "authorization_error").isUnauthenticated).toBe(false);
  });

  it("distinguishes an outstanding second factor from a permission denial", () => {
    const mfa = error(403, "mfa_required");
    expect(mfa.needsSecondFactor).toBe(true);
    // Crucially NOT forbidden: the operator holds the permission and simply has not
    // finished signing in, so the UI must prompt for a code rather than deny.
    expect(mfa.isForbidden).toBe(false);

    const denied = error(403, "authorization_error");
    expect(denied.needsSecondFactor).toBe(false);
    expect(denied.isForbidden).toBe(true);
  });

  it("reports the named blocker on a 501", () => {
    /*
     * A 501 from this API means an external dependency is unresolved and the details name
     * it. Surfacing the id is what lets the console say "Blocked: FLW-METHODS" instead of
     * "not implemented", which an operator cannot act on.
     */
    expect(error(501, "not_implemented", { blocked: "FLW-METHODS" }).blockedReason).toBe(
      "FLW-METHODS",
    );
  });

  it("falls back to a generic blocker when the API names none", () => {
    expect(error(501, "not_implemented").blockedReason).toBe("not_implemented");
  });

  it("reports no blocker for any other status", () => {
    // A 500 is a failure, not a blocked dependency, and must not be rendered as one — that
    // would tell an operator to go and read a dependency document about a genuine bug.
    expect(error(500, "internal_error").blockedReason).toBeNull();
    expect(error(400, "validation_error").blockedReason).toBeNull();
  });
});

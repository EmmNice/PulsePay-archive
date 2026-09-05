/**
 * "Not signed in" and "could not find out" are different answers.
 *
 * ## The bug
 *
 * `fetchUser` began `apiRequest("GET", "/api/auth/user").catch(() => null)`. Every failure
 * collapsed into `null`: a dropped connection, DNS, a 502 while the server redeployed. A
 * `null` user means `isAuthenticated: false`, and `ProtectedRoute` redirects that to
 * `/login`. So a customer who opened the app mid-deploy was shown a login form — told, in
 * effect, that their session had ended, when we had simply failed to ask.
 *
 * The mobile client has always drawn this distinction (`sessionCheckFailed` in
 * `context/AuthContext.tsx`) and it is why it does not flash a login screen on a bad
 * connection. These tests are the web half.
 *
 * ## Why they mock the transport
 *
 * The discriminator has to read `ApiError.status`. `apiRequest` throws for a non-2xx
 * response as well as for a transport fault, so "an error was thrown" says nothing about
 * which happened — and an earlier draft of this fix parsed the status out of the error
 * MESSAGE, which `ApiError` does not put there. That draft typechecked, passed every
 * source-level assertion, and would have shown "Can't reach PulsePay" to every signed-out
 * visitor while making login unreachable. Only exercising the function against a real
 * `ApiError` catches it, so that is what these do.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "node:fs";
import path from "node:path";

const apiRequest = vi.fn();

vi.mock("@/lib/queryClient", async () => {
  // The real ApiError, so `instanceof` is the same class the hook narrows on. A hand-rolled
  // stand-in would make these tests pass against a broken discriminator.
  class ApiError extends Error {
    constructor(
      message: string,
      public readonly code?: string,
      public readonly status?: number,
    ) {
      super(message);
      this.name = "ApiError";
    }
  }
  return { apiRequest, ApiError, queryClient: {} };
});

const { fetchUserForTest, SessionCheckFailedError, isSessionCheckFailure } = await import(
  "../hooks/use-auth"
);
const { ApiError } = await import("@/lib/queryClient");

beforeEach(() => {
  apiRequest.mockReset();
});

describe("the server answering 'no'", () => {
  it.each([401, 403])("reports %s as definitively signed out", async (status) => {
    apiRequest.mockRejectedValue(new (ApiError as any)("Unauthorized", undefined, status));
    await expect(fetchUserForTest()).resolves.toBeNull();
  });

  it("does not report a signed-out visitor as unreachable", async () => {
    /*
     * The regression that would have made login unreachable. A 401 is the commonest response
     * this endpoint gives — every first-time visitor gets one — so mistaking it for a network
     * fault breaks the front door, not an edge case.
     */
    apiRequest.mockRejectedValue(new (ApiError as any)("Unauthorized", undefined, 401));
    const result = await fetchUserForTest().catch((e: unknown) => e);
    expect(result).toBeNull();
    expect(isSessionCheckFailure(result)).toBe(false);
  });
});

describe("the server failing to answer", () => {
  it("treats a transport fault as 'could not ask', not as signed out", async () => {
    apiRequest.mockRejectedValue(new TypeError("Failed to fetch"));
    await expect(fetchUserForTest()).rejects.toThrow(SessionCheckFailedError as any);
  });

  it.each([500, 502, 503, 504])("treats %s the same way", async (status) => {
    // A 5xx from the session endpoint means the server is unwell. It is not a statement
    // about this customer's session, and must not end theirs.
    apiRequest.mockRejectedValue(new (ApiError as any)("Bad gateway", undefined, status));
    await expect(fetchUserForTest()).rejects.toThrow(SessionCheckFailedError as any);
  });

  it("tags the failure so the hook can recognise it", async () => {
    apiRequest.mockRejectedValue(new TypeError("NetworkError"));
    const error = await fetchUserForTest().catch((e: unknown) => e);
    expect(isSessionCheckFailure(error)).toBe(true);
  });

  it("does not mistake an ordinary error for a session check failure", () => {
    expect(isSessionCheckFailure(new Error("something else"))).toBe(false);
    expect(isSessionCheckFailure(null)).toBe(false);
    expect(isSessionCheckFailure(undefined)).toBe(false);
  });
});

describe("a successful answer", () => {
  it("returns the user", async () => {
    apiRequest.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ id: "u1", firstName: "Adaeze" }),
    });
    await expect(fetchUserForTest()).resolves.toEqual({ id: "u1", firstName: "Adaeze" });
  });

  it("reads a 401 that arrives as a response rather than a throw", async () => {
    // Belt and braces: if `apiRequest` ever stops throwing, a 401 must still read as
    // signed out rather than fall through to the unreachable branch.
    apiRequest.mockResolvedValue({ ok: false, status: 401, statusText: "Unauthorized" });
    await expect(fetchUserForTest()).resolves.toBeNull();
  });

  it("reads a 5xx that arrives as a response as 'could not ask'", async () => {
    apiRequest.mockResolvedValue({ ok: false, status: 503, statusText: "Service Unavailable" });
    await expect(fetchUserForTest()).rejects.toThrow(SessionCheckFailedError as any);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
 * The consumer
 *
 * Detection is worthless if the router still redirects. These are source-level because
 * ProtectedRoute pulls in the whole app graph.
 * ──────────────────────────────────────────────────────────────────────────── */

function read(rel: string): string {
  return fs.readFileSync(path.join(__dirname, "..", rel), "utf8").replace(/\r\n/g, "\n");
}
const codeOnly = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

describe("the router", () => {
  const app = codeOnly(read("CustomerApp.tsx"));
  const hook = codeOnly(read("hooks/use-auth.ts"));

  it("does not redirect to login when the check merely failed", () => {
    expect(app).toContain("!isAuthenticated && !sessionCheckFailed");
    // And the flag must be in the effect's dependencies, or the guard would go stale.
    expect(app).toContain("[isLoading, isAuthenticated, sessionCheckFailed, navigate]");
  });

  it("shows the unreachable state before the signed-out one", () => {
    /*
     * Both conditions are true in this situation. Ordering is the whole fix: the
     * `!isAuthenticated` branch renders "Redirecting to login…", which is the lie.
     */
    const failed = app.indexOf("if (sessionCheckFailed) {");
    const signedOut = app.indexOf("if (!isAuthenticated) {");
    expect(failed).toBeGreaterThan(-1);
    expect(signedOut).toBeGreaterThan(-1);
    expect(failed).toBeLessThan(signedOut);
  });

  it("tells the customer they have not been signed out, and offers a retry", () => {
    const raw = read("CustomerApp.tsx");
    expect(raw).toMatch(/have not been signed out/i);
    expect(app).toContain("retrySessionCheck()");
    expect(app).toContain("button-retry-session-check");
  });

  it("still leaves a way to sign in", () => {
    // A customer who really is signed out and also offline must not be trapped on a
    // retry screen with no route to the login form.
    expect(app).toContain("button-session-check-login");
  });

  it("never claims a session it could not verify", () => {
    /*
     * The one thing that must not happen. Optimistically assuming a session would render
     * the dashboard and then have every request on it refused, which is worse than either
     * honest answer.
     */
    expect(hook).toContain("isAuthenticated: !!user");
    expect(hook).not.toMatch(/isAuthenticated:.*sessionCheckFailed/);
  });

  it("does not report doubt once a user is already cached", () => {
    // react-query keeps the last good data through a failed refetch, so a signed-in
    // customer whose background refresh fails is not in doubt and must not be interrupted.
    expect(hook).toContain("isSessionCheckFailure(error) && !user");
  });

  it("names no vendor and no status code in the customer's copy", () => {
    const raw = read("CustomerApp.tsx");
    const panel = raw.slice(
      raw.indexOf("if (sessionCheckFailed) {"),
      raw.indexOf("if (!isAuthenticated) {"),
    );
    expect(panel.length).toBeGreaterThan(0);
    expect(panel).not.toMatch(/502|503|gateway|upstream|9psb|partner|third[- ]party/i);
  });
});

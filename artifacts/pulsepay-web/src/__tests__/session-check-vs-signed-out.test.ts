import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "node:fs";
import path from "node:path";

const apiRequest = vi.fn();

vi.mock("@/lib/queryClient", async () => {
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
    apiRequest.mockResolvedValue({ ok: false, status: 401, statusText: "Unauthorized" });
    await expect(fetchUserForTest()).resolves.toBeNull();
  });

  it("reads a 5xx that arrives as a response as 'could not ask'", async () => {
    apiRequest.mockResolvedValue({ ok: false, status: 503, statusText: "Service Unavailable" });
    await expect(fetchUserForTest()).rejects.toThrow(SessionCheckFailedError as any);
  });
});

function read(rel: string): string {
  return fs.readFileSync(path.join(__dirname, "..", rel), "utf8").replace(/\r\n/g, "\n");
}
const codeOnly = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

describe("the router", () => {
  const app = codeOnly(read("CustomerApp.tsx"));
  const hook = codeOnly(read("hooks/use-auth.ts"));

  it("does not redirect to login when the check merely failed", () => {
    expect(app).toContain("!isAuthenticated && !sessionCheckFailed");
    expect(app).toContain("[isLoading, isAuthenticated, sessionCheckFailed, navigate]");
  });

  it("shows the unreachable state before the signed-out one", () => {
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
    expect(app).toContain("button-session-check-login");
  });

  it("never claims a session it could not verify", () => {
    expect(hook).toContain("isAuthenticated: !!user");
    expect(hook).not.toMatch(/isAuthenticated:.*sessionCheckFailed/);
  });

  it("does not report doubt once a user is already cached", () => {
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

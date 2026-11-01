import { afterEach, describe, expect, it, vi } from "vitest";

const load = async () => { vi.resetModules(); return import("../identity/providers/bytid"); };
const saved = { ...process.env };
afterEach(() => { process.env = { ...saved }; vi.unstubAllGlobals(); });

describe("bytID provider", () => {
  it("is off without a key", async () => {
    delete process.env.BYTID_API_KEY;
    expect((await load()).isBytidConfigured()).toBe(false);
  });

  it("never uses a SANDBOX key in production (it would match almost any face)", async () => {
    process.env.BYTID_API_KEY = "uvk_test_abcdefghijkl";
    process.env.DEPLOY_ENV = "prod";
    expect((await load()).isBytidConfigured()).toBe(false);
    process.env.DEPLOY_ENV = "dev";
    expect((await load()).isBytidConfigured()).toBe(true);
  });

  it("runs a SANDBOX key in production only with the explicit BYTID_ALLOW_SANDBOX_IN_PROD=true opt-in", async () => {
    process.env.BYTID_API_KEY = "uvk_test_abcdefghijkl";
    process.env.DEPLOY_ENV = "prod";
    process.env.BYTID_ALLOW_SANDBOX_IN_PROD = "yes";
    expect((await load()).isBytidConfigured()).toBe(false);
    process.env.BYTID_ALLOW_SANDBOX_IN_PROD = "true";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await load()).isBytidConfigured()).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("SANDBOX key in PRODUCTION"));
    warn.mockRestore();
  });

  it("uses a live key in production", async () => {
    process.env.BYTID_API_KEY = "uvk_live_abcdefghijkl";
    process.env.DEPLOY_ENV = "prod";
    const m = await load();
    expect(m.isBytidConfigured()).toBe(true);
    expect(m.bytidEnvironment()).toBe("live");
  });

  it("sends the key as a bearer token and surfaces bytID's error code", async () => {
    process.env.BYTID_API_KEY = "uvk_test_abcdefghijkl";
    process.env.DEPLOY_ENV = "dev";
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ success: false, error: { code: "liveness_not_usable", message: "used" } }), { status: 422 }));
    vi.stubGlobal("fetch", fetchMock);
    const m = await load();
    await expect(m.bytid.faceMatch({ kind: "bvn", idNumber: "22222222201", livenessSessionId: "0b7c3f4e-0000-4000-8000-000000000001", reference: "r1" }))
      .rejects.toMatchObject({ code: "liveness_not_usable", httpStatus: 422 });
    const [url, init] = fetchMock.mock.calls[0] as any;
    expect(url).toBe("https://api.bytid.com/v1/identity/bvn/face-match");
    expect(init.headers.Authorization).toBe("Bearer uvk_test_abcdefghijkl");
  });

  it("refuses a malformed session id before calling out", async () => {
    process.env.BYTID_API_KEY = "uvk_test_abcdefghijkl";
    process.env.DEPLOY_ENV = "dev";
    const m = await load();
    expect(() => m.bytid.getLivenessSession("../balance")).toThrow();
  });
});

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.PSB_VAS_API_KEY = "test-key";
process.env.PSB_VAS_SECRET_KEY = "test-secret";
process.env.PSB_VAS_DEBIT_ACCOUNT = "1100011303";
process.env.PSB_VAS_REFERENCE_ERA = "N7Q4K2X9";

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("the sandbox deadline is shorter than production", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("uses the short sandbox deadline against the 9PSB test IP", async () => {
    process.env.PSB_VAS_BASE_URL = "http://102.216.128.75:9090";
    const vas = await import("../psb-vas");
    expect(vas.vasSandboxMode()).toBe(true);
    expect(vas.vasTimeoutMs()).toBeLessThan(30_000);
    expect(vas.vasTimeoutMs()).toBeGreaterThan(0);
  });

  it("uses the full deadline against a production host", async () => {
    process.env.PSB_VAS_BASE_URL = "https://vas.9psb.com.ng";
    const vas = await import("../psb-vas");
    expect(vas.vasSandboxMode()).toBe(false);
    expect(vas.vasTimeoutMs()).toBe(30_000);
  });

  it("decides from the HOST, not from NODE_ENV", async () => {
    process.env.NODE_ENV = "production";
    process.env.PSB_VAS_BASE_URL = "http://102.216.128.75:9090";
    const vas = await import("../psb-vas");
    expect(vas.vasSandboxMode()).toBe(true);
  });
});

describe("a silent provider produces a classified timeout, not a hang", () => {
  beforeEach(() => {
    vi.resetModules();
    process.env.PSB_VAS_BASE_URL = "http://102.216.128.75:9090";
    process.env.PSB_VAS_SANDBOX_TIMEOUT_MS = "60";
  });

  it("aborts a request that never responds", async () => {
    globalThis.fetch = vi.fn((_url: any, init: any) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" })),
        );
      });
    }) as any;

    const vas = await import("../psb-vas");
    const started = Date.now();
    await expect(vas.purchaseAirtime({ network: "MTN", phoneNumber: "08030000000", amount: 100, transactionReference: "ref-1" })).rejects.toMatchObject({
      code: "ETIMEDOUT",
    });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("tags an unreachable host as a timeout too", async () => {
    globalThis.fetch = vi.fn(() =>
      Promise.reject(Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } })),
    ) as any;

    const vas = await import("../psb-vas");
    await expect(vas.purchaseAirtime({ network: "MTN", phoneNumber: "08030000000", amount: 100, transactionReference: "ref-2" })).rejects.toMatchObject({
      code: "ETIMEDOUT",
    });
  });

  it("isVasTimeout recognises its own errors and nothing else", async () => {
    const vas = await import("../psb-vas");
    expect(vas.isVasTimeout(Object.assign(new Error("x"), { code: "ETIMEDOUT" }))).toBe(true);
    expect(vas.isVasTimeout(new Error("Insufficient balance"))).toBe(false);
    expect(vas.isVasTimeout(null)).toBe(false);
    expect(vas.isVasTimeout(undefined)).toBe(false);
    expect(vas.isVasTimeout("ETIMEDOUT")).toBe(false);
  });
});

describe("a stalled auth does not multiply", () => {
  beforeEach(() => {
    vi.resetModules();
    process.env.PSB_VAS_BASE_URL = "http://102.216.128.75:9090";
    process.env.PSB_VAS_SANDBOX_TIMEOUT_MS = "60";
  });

  it("shares one in-flight auth across concurrent callers", async () => {
    let authCalls = 0;
    globalThis.fetch = vi.fn((url: any, init: any) => {
      if (String(url).includes("/authenticate")) authCalls += 1;
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
        );
      });
    }) as any;

    const vas = await import("../psb-vas");
    const results = await Promise.allSettled([
      vas.purchaseAirtime({ network: "MTN", phoneNumber: "08030000001", amount: 100, transactionReference: "c-1" }),
      vas.purchaseAirtime({ network: "MTN", phoneNumber: "08030000002", amount: 100, transactionReference: "c-2" }),
      vas.purchaseAirtime({ network: "MTN", phoneNumber: "08030000003", amount: 100, transactionReference: "c-3" }),
    ]);

    expect(results.every((r) => r.status === "rejected")).toBe(true);
    expect(authCalls).toBe(1);
  });
});

describe("source guarantees", () => {
  it("leaves no bare fetch in the VAS client", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const src = fs.readFileSync(
      path.resolve(__dirname, "../psb-vas.ts"),
      "utf8",
    );
    const withoutComments = src
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");

    const fetchCalls = withoutComments.match(/\bfetch\(/g) ?? [];
    expect(fetchCalls).toHaveLength(1);
    expect(withoutComments).toMatch(/fetch\(url,\s*\{\s*\.\.\.init,\s*signal:\s*controller\.signal\s*\}\)/);
  });

  it("does not retry a timed-out vend", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const src = fs.readFileSync(path.resolve(__dirname, "../psb-vas.ts"), "utf8");
    const body = src.slice(src.indexOf("async function vasRequest"));
    const fn = body.slice(0, body.indexOf("\n}\n"));
    expect(fn).toMatch(/res\.status === 401 && !retried/);
    expect(fn).not.toMatch(/ETIMEDOUT[\s\S]*vasRequest</);
  });
});

/**
 * The VAS client must never hang.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THE BUG THIS PINS
 * ─────────────────────────────────────────────────────────────────────────────
 * `psb-vas.ts` — which carries ALL of airtime, data, electricity and cable — called
 * `fetch` with no `AbortController`, while its sibling `psb-waas.ts` had wrapped every
 * call in a 30-second deadline since it was written.
 *
 * The 9PSB sandbox at `102.216.128.75` routinely accepts a TCP connection and then
 * says nothing. With no signal, that falls through to undici's `headersTimeout` of
 * ~300 seconds. A single airtime purchase is an auth + a vend + up to three status
 * polls, so one request could hold an Express handler for the better part of twenty
 * minutes, never answer the customer, and leave the row in `processing` — which is
 * exactly the "airtime stuck on pending" report.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Read at module load, so they must be set before the dynamic import below.
process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.PSB_VAS_API_KEY = "test-key";
process.env.PSB_VAS_SECRET_KEY = "test-secret";
process.env.PSB_VAS_DEBIT_ACCOUNT = "1100011303";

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
    /*
     * SHORTER on sandbox, deliberately. The instinct with a flaky test server is to
     * be patient, but it does not answer slowly — it does not answer. Waiting 30s
     * per call across five calls is two and a half minutes of spinner to learn
     * nothing; a short deadline turns the hang into a prompt, classified failure the
     * refund path can act on.
     */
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
    /*
     * This deployment runs NODE_ENV=production against the sandbox IP, so NODE_ENV is
     * precisely the wrong signal. Same rule `kyc/tier2Sandbox.ts` documents.
     */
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
    /*
     * The exact sandbox failure: the socket opens and nothing ever comes back. Modelled
     * as a fetch that only settles when its own signal aborts — so if the client passed
     * no signal, this test would hang, which is the behaviour being outlawed.
     */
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
    // Bounded by our deadline, nowhere near undici's ~300s default.
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("tags an unreachable host as a timeout too", async () => {
    /*
     * ECONNREFUSED is the same thing to a caller: no answer. Tagging it identically
     * means one `isVasTimeout` check covers every way the socket can fail to produce
     * a response, so the refund logic needs a single branch rather than a list.
     */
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
    // A provider DECLINE must not be mistaken for silence — the refund decision
    // differs, and a decline is safe to act on immediately.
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
    /*
     * There was no in-flight de-duplication, so ten simultaneous purchases opened ten
     * auth requests to a server already failing to answer one — and each waited its
     * own full timeout. One shared attempt means a stalled auth costs one timeout for
     * everybody.
     */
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
    /*
     * Structural, because this is the property that regressed once and would regress
     * silently again: a new endpoint added with a plain `fetch` inherits no deadline
     * and no classification, and nothing would fail until a purchase hung in
     * production. The one permitted call site is inside `vasFetchText`, which is the
     * wrapper that owns the AbortController.
     */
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
    // And that one call must carry the signal.
    expect(withoutComments).toMatch(/fetch\(url,\s*\{\s*\.\.\.init,\s*signal:\s*controller\.signal\s*\}\)/);
  });

  it("does not retry a timed-out vend", async () => {
    /*
     * Only a 401 is replayed, and the reason is money: a 401 was never authenticated
     * so nothing happened at 9PSB, whereas a vend that TIMED OUT may well have
     * reached them. Replaying that could double-charge. Timeouts are resolved by
     * requery instead, which is safe because the reference is deterministic.
     */
    const fs = await import("node:fs");
    const path = await import("node:path");
    const src = fs.readFileSync(path.resolve(__dirname, "../psb-vas.ts"), "utf8");
    const body = src.slice(src.indexOf("async function vasRequest"));
    const fn = body.slice(0, body.indexOf("\n}\n"));
    expect(fn).toMatch(/res\.status === 401 && !retried/);
    // No timeout-driven replay anywhere in the request function.
    expect(fn).not.toMatch(/ETIMEDOUT[\s\S]*vasRequest</);
  });
});

import { describe, it, expect, vi, afterEach } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.PSB_VAS_API_KEY = "k";
process.env.PSB_VAS_SECRET_KEY = "s";
process.env.PSB_VAS_DEBIT_ACCOUNT = "1100011303";
process.env.PSB_VAS_REFERENCE_ERA = "N7Q4K2X9";
process.env.PSB_VAS_BASE_URL = "http://102.216.128.75:9090";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
  vi.resetModules();
});

function mockProvider(body: unknown, httpStatus = 200) {
  globalThis.fetch = vi.fn((url: any) => {
    const u = String(url);
    if (u.includes("/authenticate")) {
      return Promise.resolve(
        new Response(JSON.stringify({ status: "success", responseCode: "200", data: { accessToken: "t" } }), {
          status: 200,
        }),
      );
    }
    return Promise.resolve(new Response(JSON.stringify(body), { status: httpStatus }));
  }) as any;
}

describe("the provider's responseCode survives as a verdict", () => {
  it("attaches responseCode 300 to the thrown error", async () => {
    mockProvider({ status: "404", responseCode: "300" });
    const vas = await import("../psb-vas");
    await expect(
      vas.purchaseAirtime({ network: "GLO", phoneNumber: "09152466555", amount: 100, transactionReference: "9PA000000000000050" }),
    ).rejects.toMatchObject({ providerResponseCode: "300" });
  });

  it("does not rely on the HTTP status, which lies", async () => {
    mockProvider({ status: "failed", responseCode: "400", message: "transaction reference should be between 18 - 25 characters" }, 202);
    const vas = await import("../psb-vas");
    await expect(
      vas.purchaseAirtime({ network: "MTN", phoneNumber: "08031234567", amount: 100, transactionReference: "short" }),
    ).rejects.toMatchObject({ providerResponseCode: "400" });
  });
});

describe("isVasDefinitiveFailure", () => {
  it("treats a stated failure or rejection as definitive", async () => {
    const vas = await import("../psb-vas");
    for (const code of ["300", "400", "401", "403", "404"]) {
      expect(vas.isVasDefinitiveFailure(Object.assign(new Error("x"), { providerResponseCode: code }))).toBe(true);
    }
  });

  it("does NOT treat a 500 as definitive", async () => {
    const vas = await import("../psb-vas");
    expect(vas.isVasDefinitiveFailure(Object.assign(new Error("x"), { providerResponseCode: "500" }))).toBe(false);
  });

  it("does not treat a timeout as definitive", async () => {
    const vas = await import("../psb-vas");
    expect(vas.isVasDefinitiveFailure(Object.assign(new Error("t"), { code: "ETIMEDOUT" }))).toBe(false);
    expect(vas.isVasDefinitiveFailure(new Error("plain"))).toBe(false);
    expect(vas.isVasDefinitiveFailure(null)).toBe(false);
  });
});

describe("deliverBill refunds a stated failure instead of parking it", () => {
  it("checks the verdict BEFORE requerying", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const src = fs.readFileSync(path.resolve(__dirname, "../psb-bills.ts"), "utf8");

    const fn = src.slice(src.indexOf("export async function deliverBill"));
    const body = fn.slice(0, fn.indexOf("\n// ── Reconciliation worker"));

    const retryPolls = [...body.matchAll(/poll(?:Topup|Bills)Status\(reference, 2, 1500\)/g)].map(
      (m) => m.index as number,
    );
    expect(retryPolls, "expected a retry poll in each of the two branches").toHaveLength(2);

    const verdicts = [...body.matchAll(/isVasDefinitiveFailure\(err\)/g)].map((m) => m.index as number);
    expect(verdicts, "expected a verdict check in each of the two branches").toHaveLength(2);

    for (const pollAt of retryPolls) {
      const preceding = verdicts.filter((v) => v < pollAt);
      expect(preceding.length, "a retry poll runs before any verdict check").toBeGreaterThan(0);
      const nearest = Math.max(...preceding);
      // The verdict branch now also holds the never-recorded handover check (topupNeverRecorded),
      // so the poll sits a little further below it; it must still be the very next block.
      expect(pollAt - nearest).toBeLessThan(1400);
    }
  });

  it("maps the status endpoint's bare \"404\" to its own outcome, not to pending", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const src = fs.readFileSync(path.resolve(__dirname, "../psb-bills.ts"), "utf8");
    const fn = src.slice(src.indexOf("function normalizeStatus"));
    const body = fn.slice(0, fn.indexOf("\n}"));
    expect(body).toMatch(/"404"/);
    expect(body).toMatch(/NOT_FOUND/);
    expect(body).not.toMatch(/=== "404"[\s\S]{0,40}IN_PROGRESS/);
  });
});

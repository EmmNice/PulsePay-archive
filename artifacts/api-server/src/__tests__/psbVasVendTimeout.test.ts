import { describe, expect, it, vi } from "vitest";

vi.mock("../db", () => ({
  get db(): never {
    throw new Error("timeout selection is pure — it must not read the database");
  },
  pool: {},
}));
vi.mock("../storage", () => ({ storage: {} }));

const ORIGINAL = { ...process.env };

async function load(env: Record<string, string | undefined>) {
  vi.resetModules();
  process.env = { ...ORIGINAL, ...env };
  return await import("../psb-vas.js");
}

const SANDBOX = "http://102.216.128.75:9090";
const LIVE = "https://api.9psb.com.ng";

describe("which calls are vends", () => {
  it("recognises the three money-moving endpoints", async () => {
    const { isVendPath } = await load({ PSB_BASE_URL: SANDBOX });
    for (const p of [
      "/vas/api/v1/topup/airtime",
      "/vas/api/v1/topup/data",
      "/vas/api/v1/billspayment/pay",
    ]) {
      expect(isVendPath(p), p).toBe(true);
    }
  });

  it("treats everything else as a read", async () => {
    const { isVendPath } = await load({ PSB_BASE_URL: SANDBOX });
    for (const p of [
      "/identity/api/v1/authenticate",
      "/vas/api/v1/topup/network?phone=09124455555",
      "/vas/api/v1/topup/dataPlans?phone=09124455555",
      "/vas/api/v1/topup/status?transReference=9PA000000000004242",
      "/vas/api/v1/billspayment/categories",
      "/vas/api/v1/billspayment/billers/4",
      "/vas/api/v1/billspayment/fields/CW-DSTV",
      "/vas/api/v1/billspayment/validate",
      "/vas/api/v1/billspayment/status?transReference=9PB000000000004242",
    ]) {
      expect(isVendPath(p), p).toBe(false);
    }
  });

  it("does not mistake `validate` for `pay`", async () => {
    const { isVendPath } = await load({ PSB_BASE_URL: SANDBOX });
    expect(isVendPath("/vas/api/v1/billspayment/validate")).toBe(false);
    expect(isVendPath("/vas/api/v1/billspayment/pay")).toBe(true);
  });
});

describe("the sandbox deadlines", () => {
  it("gives a vend more than the SLOWEST measured latency, not the average", async () => {
    const { vasTimeoutMs } = await load({ PSB_BASE_URL: SANDBOX });
    const MEASURED_WORST_CASE_MS = 44_720;
    expect(vasTimeoutMs("/vas/api/v1/topup/airtime")).toBeGreaterThan(MEASURED_WORST_CASE_MS);
    expect(vasTimeoutMs("/vas/api/v1/billspayment/pay")).toBeGreaterThan(MEASURED_WORST_CASE_MS);
  });

  it("keeps a vend BELOW the mobile client's BILL request budget", async () => {
    const { vasTimeoutMs } = await load({ PSB_BASE_URL: SANDBOX });
    const CLIENT_BILL_BUDGET_MS = 90_000;
    expect(vasTimeoutMs("/vas/api/v1/billspayment/pay")).toBeLessThan(CLIENT_BILL_BUDGET_MS - 10_000);
  });

  it("keeps reads on the short deadline", async () => {
    const { vasTimeoutMs } = await load({ PSB_BASE_URL: SANDBOX });
    expect(vasTimeoutMs("/vas/api/v1/topup/network?phone=1")).toBe(12_000);
    expect(vasTimeoutMs()).toBe(12_000);
  });

  it("gives a vend strictly longer than a read", async () => {
    const { vasTimeoutMs } = await load({ PSB_BASE_URL: SANDBOX });
    expect(vasTimeoutMs("/vas/api/v1/topup/airtime")).toBeGreaterThan(
      vasTimeoutMs("/vas/api/v1/topup/status?transReference=x"),
    );
  });

  it("is overridable, so an operator can retune without a deploy", async () => {
    const { vasTimeoutMs } = await load({
      PSB_BASE_URL: SANDBOX,
      PSB_VAS_SANDBOX_VEND_TIMEOUT_MS: "70000",
      PSB_VAS_SANDBOX_TIMEOUT_MS: "9000",
    });
    expect(vasTimeoutMs("/vas/api/v1/topup/airtime")).toBe(70_000);
    expect(vasTimeoutMs("/vas/api/v1/topup/network")).toBe(9_000);
  });
});

describe("the live host is unaffected", () => {
  it("uses the production deadline for reads AND vends", async () => {
    const { vasTimeoutMs } = await load({ PSB_BASE_URL: LIVE });
    expect(vasTimeoutMs("/vas/api/v1/topup/airtime")).toBe(30_000);
    expect(vasTimeoutMs("/vas/api/v1/topup/network")).toBe(30_000);
  });

  it("still honours PAYMENT_REQUEST_TIMEOUT_MS on the live host", async () => {
    const { vasTimeoutMs } = await load({
      PSB_BASE_URL: LIVE,
      PAYMENT_REQUEST_TIMEOUT_MS: "25000",
    });
    expect(vasTimeoutMs("/vas/api/v1/topup/airtime")).toBe(25_000);
  });
});

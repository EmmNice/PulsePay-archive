import { afterEach, describe, expect, it, vi } from "vitest";

const KEYS = ["PSB_VAS_API_KEY", "PSB_VAS_SECRET_KEY", "PSB_VAS_REFERENCE_ERA"] as const;
const original = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));

afterEach(() => {
  vi.restoreAllMocks();
  for (const key of KEYS) {
    const value = original[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  vi.resetModules();
});

async function load(era?: string) {
  process.env.PSB_VAS_API_KEY = "test-key";
  process.env.PSB_VAS_SECRET_KEY = "test-secret";
  if (era === undefined) delete process.env.PSB_VAS_REFERENCE_ERA;
  else process.env.PSB_VAS_REFERENCE_ERA = era;
  vi.resetModules();
  return import("../psb-vas.js");
}

describe.sequential("9PSB VAS reference-era gate", () => {
  it("disables new vends but keeps recovery enabled when the era is missing", async () => {
    const vas = await load();
    expect(vas.psbVasRecoveryEnabled).toBe(true);
    expect(vas.psbVasEnabled).toBe(false);
    expect(vas.psbVasReferenceEraIssue).toMatch(/not configured/i);
  });

  it("keeps status recovery authenticated when the era is missing", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/authenticate")) {
        return new Response(
          JSON.stringify({ data: { accessToken: "opaque-test-token", expiresIn: 3600 } }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ responseCode: "200", data: { transactionStatus: "success", description: "done" } }),
        { status: 200 },
      );
    });
    const vas = await load();

    await expect(vas.getTopupStatus("9PA000000000000123")).resolves.toEqual({
      status: "success",
      description: "done",
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("disables new vends for malformed eras", async () => {
    const vas = await load("1A");
    expect(vas.psbVasRecoveryEnabled).toBe(true);
    expect(vas.psbVasEnabled).toBe(false);
    expect(vas.psbVasReferenceEraIssue).toMatch(/start with a letter/i);
  });

  it("enables new vends with the staged stable era", async () => {
    const vas = await load("r8");
    expect(vas.psbVasRecoveryEnabled).toBe(true);
    expect(vas.psbVasEnabled).toBe(true);
    expect(vas.psbVasReferenceEra).toBe("R8");
    expect(vas.psbVasReferenceEraIssue).toBeNull();
  });
});

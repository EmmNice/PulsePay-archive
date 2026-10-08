import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ORIGINAL_ENV = { ...process.env };

async function loadEnabled(referenceEra?: string) {
  vi.resetModules();
  process.env.PSB_VAS_API_KEY = "test-key";
  process.env.PSB_VAS_SECRET_KEY = "test-secret";
  if (referenceEra === undefined) delete process.env.PSB_VAS_REFERENCE_ERA;
  else process.env.PSB_VAS_REFERENCE_ERA = referenceEra;
  return (await import("../psb-vas.js")).psbVasEnabled;
}

describe("legacy 9PSB VAS rollback gate", () => {
  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV };
    vi.resetModules();
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    vi.resetModules();
  });

  it("keeps phase-one vending unchanged before an era is configured", async () => {
    await expect(loadEnabled()).resolves.toBe(true);
    await expect(loadEnabled("   ")).resolves.toBe(true);
  });

  it("stops legacy vending when a reference era is configured", async () => {
    await expect(loadEnabled("R8")).resolves.toBe(false);
  });
});

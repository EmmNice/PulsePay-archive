import { describe, it, expect } from "vitest";

process.env.NODE_ENV = "production";
process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.FACIAL_VERIFICATION_PROVIDER = "mock";
process.env.ALLOW_TEST_MODE = "true";

const { getFacialProvider, FacialVerificationService, FacialVerificationError, biometricConfig } =
  await import("../index");
const { isProduction, testModeAllowed } = await import("../../env");

describe("the mock facial engine in production", () => {
  it("is genuinely running as production for the purposes of this test", () => {
    expect(isProduction).toBe(true);
  });

  it("has test mode refused despite ALLOW_TEST_MODE=true", () => {
    expect(testModeAllowed).toBe(false);
    expect(biometricConfig.mockAllowed).toBe(false);
  });

  it("is refused by the factory even though it is the configured provider", () => {
    expect(biometricConfig.provider).toBe("mock");
    expect(() => getFacialProvider()).toThrow(FacialVerificationError);
    expect(() => getFacialProvider()).toThrow(/not available in production/i);
  });

  it("makes the service report itself unavailable rather than throwing", () => {
    expect(FacialVerificationService.isAvailable()).toBe(false);
    expect(FacialVerificationService.providerName()).toBe("none");
  });

  it("means no customer is ever routed into a facial check it cannot perform", async () => {
    await expect(FacialVerificationService.canVerify("any-user")).resolves.toBe(false);
  });
});

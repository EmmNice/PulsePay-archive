/**
 * The mock facial engine must be unreachable in production.
 *
 * ## Why this needs its own file
 *
 * `isProduction` and `testModeAllowed` in env.ts are evaluated once, when the module
 * is first imported. That is deliberate and documented there. It means a test cannot
 * set `process.env.NODE_ENV = "production"` partway through a file and expect the
 * guard to notice — the constant was fixed before the assignment ran.
 *
 * Vitest gives each test FILE its own module registry, so setting the environment at
 * the top of a file, before any import of the code under test, is the only way to
 * exercise a module-load constant honestly. Hence one small file for one assertion.
 *
 * ## Why the assertion matters
 *
 * MockFacialProvider decides whether a face matches by looking for a marker string in
 * the image. In production that is not a mock, it is an authentication bypass: a
 * facial check is what restores access to an account locked after five failed
 * passwords. The guard lives in the factory rather than the adapter so that no
 * combination of environment variables can select it.
 */
import { describe, it, expect } from "vitest";

// Set BEFORE importing anything that reads the environment.
process.env.NODE_ENV = "production";
process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
// Deliberately ask for the mock, and deliberately try to enable test mode. Neither
// may be enough.
process.env.FACIAL_VERIFICATION_PROVIDER = "mock";
process.env.ALLOW_TEST_MODE = "true";

const { getFacialProvider, FacialVerificationService, FacialVerificationError, biometricConfig } =
  await import("../index");
const { isProduction, testModeAllowed } = await import("../../env");

describe("the mock facial engine in production", () => {
  it("is genuinely running as production for the purposes of this test", () => {
    // Guards the test itself: if this were false, every assertion below would pass
    // while proving nothing about production.
    expect(isProduction).toBe(true);
  });

  it("has test mode refused despite ALLOW_TEST_MODE=true", () => {
    // testModeAllowed is `flag AND not production`, so production wins. This is the
    // first of the two independent reasons the mock cannot be selected.
    expect(testModeAllowed).toBe(false);
    expect(biometricConfig.mockAllowed).toBe(false);
  });

  it("is refused by the factory even though it is the configured provider", () => {
    expect(biometricConfig.provider).toBe("mock");
    expect(() => getFacialProvider()).toThrow(FacialVerificationError);
    expect(() => getFacialProvider()).toThrow(/not available in production/i);
  });

  it("makes the service report itself unavailable rather than throwing", () => {
    // Callers are auth paths. They must get a clean "no" instead of a 500.
    expect(FacialVerificationService.isAvailable()).toBe(false);
    expect(FacialVerificationService.providerName()).toBe("none");
  });

  it("means no customer is ever routed into a facial check it cannot perform", async () => {
    // canVerify is what the login handler consults before REQUIRING a facial check.
    // False here is what stops a lockout becoming permanent.
    await expect(FacialVerificationService.canVerify("any-user")).resolves.toBe(false);
  });
});

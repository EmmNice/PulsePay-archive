/*
 * Registration must be finished before the product opens; BVN verification must be proven.
 *
 * Reported: (1) a customer who stopped mid-registration could sign in and use the app;
 * (2) a customer skipped the selfie on "Verify your BVN" and reached the dashboard without
 * entering a code either.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { onboardingGateBlocks, onboardingIncompleteBody, OPEN_BEFORE_ONBOARDING_PREFIXES } = await import(
  "../onboarding.js"
);
const { bvnInitiateOutcome } = await import("../payment/adapters/PsbAdapter.js");

const src = (rel: string) => readFileSync(join(import.meta.dirname, "..", rel), "utf8");

describe("onboardingGateBlocks", () => {
  const unfinished = { onboardingStep: "VERIFY" };

  it("refuses the product to an account that has not finished registering", () => {
    for (const path of [
      "/api/wallet",
      "/api/transactions",
      "/api/transfers/send",
      "/api/cards",
      "/api/kyc/tier1",
      "/api/user/pin/set",
      "/api/notifications",
      "/api/virtual-account",
    ]) {
      expect(onboardingGateBlocks(unfinished, path), path).toBe(true);
      expect(onboardingGateBlocks({ onboardingStep: "PROFILE" }, path), path).toBe(true);
      expect(onboardingGateBlocks({ onboardingStep: "PERSONAL" }, path), path).toBe(true);
    }
  });

  it("keeps the registration steps, sign-in and help open", () => {
    for (const path of [
      "/api/auth/me",
      "/api/auth/verify-phone",
      "/api/auth/resend-otp",
      "/api/auth/logout",
      "/api/onboarding/status",
      "/api/onboarding/profile",
      "/api/support/tickets",
      "/api/push/expo-token",
    ]) {
      expect(onboardingGateBlocks(unfinished, path), path).toBe(false);
    }
    expect(OPEN_BEFORE_ONBOARDING_PREFIXES).not.toContain("/api/wallet");
  });

  it("ignores a query string, so it cannot be used to slip past the prefix check", () => {
    expect(onboardingGateBlocks(unfinished, "/api/wallet?x=/api/auth/")).toBe(true);
    expect(onboardingGateBlocks(unfinished, "/api/auth/me?x=1")).toBe(false);
  });

  it("lets a finished customer, and staff, through", () => {
    expect(onboardingGateBlocks({ onboardingStep: "COMPLETE" }, "/api/wallet")).toBe(false);
    expect(onboardingGateBlocks({ onboardingStep: "VERIFY", isAdmin: true }, "/api/wallet")).toBe(false);
    expect(onboardingGateBlocks({ onboardingStep: "VERIFY", isSuperAdmin: true }, "/api/wallet")).toBe(false);
  });

  it("tells the app where the customer stopped", () => {
    expect(onboardingIncompleteBody("ADDRESS")).toEqual({
      code: "ONBOARDING_INCOMPLETE",
      onboardingStep: "PROFILE",
      message: "Finish setting up your account to continue.",
    });
  });

  it("is enforced in the shared isAuthenticated, which every customer route module receives", () => {
    const routes = src("routes/routes.ts");
    const start = routes.indexOf("const isAuthenticated = async");
    const body = routes.slice(start, routes.indexOf("const getUserId", start));
    expect(body).toContain("onboardingGateBlocks(user, req.originalUrl ?? req.url");
    expect(body.indexOf("onboardingGateBlocks(")).toBeLessThan(body.indexOf("return next();"));
    expect(routes).toContain("registerOnboardingRoutes(app, isAuthenticated, getUserId)");
  });
});

describe("bvnInitiateOutcome: a BVN is verified only by a matched selfie or a code", () => {
  it("never completes an OTP-mode request without the code — a SUCCESS becomes PENDING", () => {
    expect(bvnInitiateOutcome("OTP", "SUCCESS", true)).toBe("PENDING");
    expect(bvnInitiateOutcome("OTP", "SUCCESS", undefined)).toBe("PENDING");
    expect(bvnInitiateOutcome("OTP", "PENDING", undefined)).toBe("PENDING");
  });

  it("counts a selfie only when the provider says it matched", () => {
    expect(bvnInitiateOutcome("FACIAL", "SUCCESS", true)).toBe("SUCCESS");
    expect(bvnInitiateOutcome("FACIAL", "SUCCESS", undefined)).toBe("FAILED");
    expect(bvnInitiateOutcome("FACIAL", "SUCCESS", false)).toBe("FAILED");
  });

  it("passes failures through", () => {
    expect(bvnInitiateOutcome("FACIAL", "FAILED", undefined)).toBe("FAILED");
    expect(bvnInitiateOutcome("OTP", "FAILED", undefined)).toBe("FAILED");
  });

  it("is what verifyBvn reports", () => {
    const adapter = src("payment/adapters/PsbAdapter.ts");
    expect(adapter).toContain('bvnInitiateOutcome(params.image ? "FACIAL" : "OTP", r.status, d?.validated)');
    expect(adapter).toContain('verified:    status === "SUCCESS"');
    expect(adapter).not.toContain('r.status === "SUCCESS" && (d?.validated ?? true),\n        status:      r.status');
  });
});

describe("/api/kyc/tier1 reuses what registration saved", () => {
  const routes = src("routes/routes.ts");
  const start = routes.indexOf('app.post("/api/kyc/tier1"');
  const route = routes.slice(start, routes.indexOf('app.post("/api/kyc/address"', start));

  it("falls back to the stored date of birth and gender before requiring them", () => {
    expect(route.indexOf("if (!dateOfBirth) dateOfBirth = readDateOfBirth(user)")).toBeGreaterThan(-1);
    expect(route.indexOf("readDateOfBirth(user)")).toBeLessThan(route.indexOf('code: "DATE_OF_BIRTH_REQUIRED"'));
    expect(route).toContain("if (!requestedGender && user.gender) requestedGender = user.gender;");
  });

  it("still requires the BVN-linked phone, which may differ from the signup phone", () => {
    expect(route).toContain('if (!phone) { res.status(400).json({ message: "Phone number is required" });');
  });
});

describe("a sign-in stops the previous account's notifications reaching this phone", () => {
  it("retires other accounts' push registrations for the device", () => {
    const storage = src("storage.ts");
    const fn = storage.slice(storage.indexOf("async disablePushDevicesOfOtherUsers"));
    expect(fn).toContain("WHERE device_id = ${deviceId} AND user_id <> ${userId} AND disabled_at IS NULL");
  });

  it("on every sign-in path, via the shared post-sign-in cleanup", () => {
    const auth = src("localAuth.ts");
    const helper = auth.slice(auth.indexOf("async function retireForeignBearerFamily"));
    expect(helper.slice(0, 1500)).toContain("storage.disablePushDevicesOfOtherUsers(deviceId, userId)");
    expect(auth.match(/await retireForeignBearerFamily\(req, /g)?.length).toBe(5);
  });
});

import { describe, expect, it } from "vitest";
import {
  type Me,
  can,
  canUseDeveloperTools,
  viewFromLoginStatus,
  viewFromMe,
} from "./session.js";

const me = (over: Partial<Me> = {}): Me => ({
  businessId: 1,
  email: "m@e.test",
  role: "owner",
  mfaSatisfied: true,
  mfaEnrolled: true,
  mfaRequired: true,
  liveEnabled: false,
  permissions: ["payments:read", "payments:write"],
  ...over,
});

describe("which screen to show from /v1/me", () => {
  it("signs a fully-authenticated user in", () => {
    expect(viewFromMe(me())).toBe("signed_in");
  });

  it("shows sign-in when there is no session", () => {
    expect(viewFromMe(null)).toBe("signed_out");
  });

  it("does not sign in a half-authenticated session", () => {
    /*
     * The property that matters: a session with a password but no completed second factor
     * must not reach the dashboard. It shows the MFA screen instead.
     */
    expect(viewFromMe(me({ mfaSatisfied: false, mfaEnrolled: true }))).toBe("mfa_required");
  });

  it("routes an MFA-required user who has not enrolled to enrolment", () => {
    expect(viewFromMe(me({ mfaSatisfied: false, mfaEnrolled: false }))).toBe("mfa_enrolment_required");
  });
});

describe("which screen to show from a login result", () => {
  it("maps each backend status", () => {
    expect(viewFromLoginStatus("authenticated")).toBe("signed_in");
    expect(viewFromLoginStatus("mfa_required")).toBe("mfa_required");
    expect(viewFromLoginStatus("mfa_enrollment_required")).toBe("mfa_enrolment_required");
  });

  it("keeps a business-selection or unknown status on the sign-in screen", () => {
    expect(viewFromLoginStatus("business_selection_required")).toBe("signed_out");
    expect(viewFromLoginStatus("nonsense")).toBe("signed_out");
  });
});

describe("permission gating for rendering", () => {
  it("reflects a held permission", () => {
    expect(can(me(), "payments:write")).toBe(true);
    expect(can(me(), "payouts:write")).toBe(false);
  });

  it("grants nothing to a half-authenticated session", () => {
    // Even if the principal lists permissions, an unsatisfied second factor grants none —
    // matching the backend, which returns an empty list until MFA completes.
    const half = me({ mfaSatisfied: false, permissions: ["payments:read", "payments:write"] });
    expect(can(half, "payments:read")).toBe(false);
  });

  it("grants nothing when signed out", () => {
    expect(can(null, "payments:read")).toBe(false);
  });

  it("shows the developer section only to a user who can use it", () => {
    expect(canUseDeveloperTools(me({ permissions: ["api_keys:read"] }))).toBe(true);
    expect(canUseDeveloperTools(me({ permissions: ["webhooks:read"] }))).toBe(true);
    expect(canUseDeveloperTools(me({ permissions: ["payments:read"] }))).toBe(false);
  });
});

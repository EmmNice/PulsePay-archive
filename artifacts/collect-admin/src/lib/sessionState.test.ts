/**
 * The session state mapping.
 *
 * Three states, and the two ways of getting it wrong are both serious:
 *
 *   · Treating `pending_mfa` as authenticated shows the whole console to a session that
 *     holds no permissions. Every request then returns 403 and the operator sees a fully
 *     drawn console where nothing loads — which looks like an outage.
 *   · Treating authenticated as anonymous locks out a legitimately signed-in operator.
 *
 * So each branch is asserted explicitly, including the malformed responses, because failing
 * closed on those is a deliberate choice rather than an accident of the code's shape.
 */
import { describe, expect, it } from "vitest";
import type { SessionResponse } from "./api.js";
import { toSessionState } from "./sessionState.js";

const staff = {
  id: "stf_1",
  email: "ada@pulsepay.test",
  fullName: "Ada Okonkwo",
  role: "operations" as const,
};

describe("toSessionState", () => {
  it("maps an unauthenticated response to anonymous", () => {
    expect(toSessionState({ authenticated: false })).toEqual({ status: "anonymous" });
  });

  it("maps a satisfied second factor to authenticated, with its permissions", () => {
    const state = toSessionState({
      authenticated: true,
      staff,
      mfa: { satisfied: true, enrolled: true },
      permissions: ["admin:dashboard:read", "admin:merchants:read"],
      session: { expiresAt: "2026-08-18T12:30:00.000Z", absoluteExpiresAt: "2026-08-18T20:00:00.000Z" },
    });

    expect(state.status).toBe("authenticated");
    if (state.status !== "authenticated") throw new Error("unreachable");
    expect(state.staff.email).toBe("ada@pulsepay.test");
    expect(state.renderPermissions.has("admin:merchants:read")).toBe(true);
    expect(state.renderPermissions.has("admin:fees:write")).toBe(false);
    expect(state.expiresAt).toBe("2026-08-18T12:30:00.000Z");
  });

  it("maps an enrolled but unsatisfied factor to pending_mfa, not authenticated", () => {
    const state = toSessionState({
      authenticated: true,
      staff,
      mfa: { satisfied: false, enrolled: true },
      permissions: [],
    });

    expect(state).toEqual({ status: "pending_mfa", enrolmentRequired: false, role: "operations" });
  });

  it("asks for enrolment when the account has never enrolled", () => {
    const state = toSessionState({
      authenticated: true,
      staff,
      mfa: { satisfied: false, enrolled: false },
    });

    expect(state).toEqual({ status: "pending_mfa", enrolmentRequired: true, role: "operations" });
  });

  it("fails closed when the mfa object is missing entirely", () => {
    /*
     * A response without `mfa` must land in pending_mfa, never authenticated. Defaulting the
     * other way would mean any response shape the console did not anticipate produced a
     * fully unlocked console — the exact failure mode that makes a client-side check
     * worthless.
     */
    const state = toSessionState({ authenticated: true, staff } as SessionResponse);
    expect(state.status).toBe("pending_mfa");
    if (state.status !== "pending_mfa") throw new Error("unreachable");
    expect(state.enrolmentRequired).toBe(true);
  });

  it("treats authenticated-with-no-staff as anonymous rather than rendering a shell", () => {
    // Incoherent: the API always sends a staff record alongside authenticated: true. Better
    // to show the sign-in form than a console with no identity in its top bar.
    const state = toSessionState({
      authenticated: true,
      mfa: { satisfied: true, enrolled: true },
      permissions: ["admin:dashboard:read"],
    });
    expect(state).toEqual({ status: "anonymous" });
  });

  it("renders no navigation when permissions are absent", () => {
    const state = toSessionState({
      authenticated: true,
      staff,
      mfa: { satisfied: true, enrolled: true },
    });

    expect(state.status).toBe("authenticated");
    if (state.status !== "authenticated") throw new Error("unreachable");
    // An empty set means an empty nav, which is the conservative outcome. Enforcement is
    // server-side regardless, so this can only ever hide a control, never expose one.
    expect(state.renderPermissions.size).toBe(0);
  });
});

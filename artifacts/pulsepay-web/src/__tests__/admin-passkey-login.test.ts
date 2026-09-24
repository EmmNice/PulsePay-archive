import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const WEB = join(import.meta.dirname, "..");
const login = readFileSync(join(WEB, "pages", "AdminLogin.tsx"), "utf8");
const admin = readFileSync(join(WEB, "pages", "Admin.tsx"), "utf8");

describe("the login screen signs in as a staff identity and honours the server's factor", () => {
  it("authenticates against the standalone staff login, not the customer login", () => {
    expect(login).toContain('adminFetch("POST", "/api/staff/auth/login"');
    expect(login).not.toContain('adminFetch("POST", "/api/auth/login"');
  });

  it("branches on the server-declared second factor (no client-side assumption of OTP)", () => {
    const at = login.indexOf('adminFetch("POST", "/api/staff/auth/login"');
    const body = login.slice(at, login.indexOf("    } finally {", at));
    expect(body).toContain('data.secondFactor === "passkey"');
    expect(body.indexOf('data.secondFactor')).toBeLessThan(body.indexOf("sendOtp(data.staffAccountId"));
  });

  it("routes a passkey holder to the passkey screen", () => {
    expect(login).toContain('if (data.secondFactor === "passkey")');
    expect(login).toContain('setScreen("passkey")');
  });

  it("tells an un-enrolled admin to get enrolled instead of showing a dead OTP box", () => {
    expect(login).toContain('data.secondFactor === "enrolment_required"');
    expect(login).toContain("A passkey is required for staff access");
  });
});

describe("the passkey ceremony", () => {
  it("gets its options from the server and posts the assertion back", () => {
    expect(login).toContain('"/api/staff/auth/webauthn/login/options"');
    expect(login).toContain('"/api/staff/auth/webauthn/login/verify"');
    expect(login).toContain("startAuthentication({ optionsJSON: optData.options })");
  });

  it("sends the password-step proof with both calls, never a bare user id alone", () => {
    const at = login.indexOf("async function runPasskey");
    const body = login.slice(at, login.indexOf("\n  }", at));
    expect(body.match(/challengeToken/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
  });

  it("does the same post-2FA work as the OTP path, from one function", () => {
    expect(login).toContain("async function finishAdminSignIn(data: any)");
    expect(login.match(/finishAdminSignIn\(/g) ?? []).toHaveLength(3);
    const at = login.indexOf("async function finishAdminSignIn");
    const body = login.slice(at, login.indexOf("async function sendOtp", at));
    expect(body).toContain('sessionStorage.setItem("staffToken"');
    expect(body).toContain('window.location.href = "/admin"');
  });

  it("offers no code fallback on the passkey screen", () => {
    const at = login.indexOf('{screen === "passkey" && (');
    const screen = login.slice(at, login.indexOf('{screen === "otp" && (', at));
    expect(screen).not.toContain("sendOtp");
    expect(screen).toContain("Codes\n                sent by email are not accepted");
  });

  it("distinguishes a cancelled prompt from a rejected assertion in the message only", () => {
    expect(login).toContain('err?.name === "NotAllowedError"');
  });
});

describe("enrolment lives in the console", () => {
  it("registers a key against the server's options", () => {
    expect(admin).toContain('"/api/staff/webauthn/register/options"');
    expect(admin).toContain('"/api/staff/webauthn/register/verify"');
    expect(admin).toContain("startRegistration({ optionsJSON: optData.options })");
  });

  it("lists the registered devices and allows removal", () => {
    expect(admin).toContain('queryKey: ["/api/staff/webauthn/credentials"]');
    expect(admin).toContain("revokePasskeyMutation");
    expect(admin).toContain('data-testid="admin-passkey-card"');
  });

  it("is on the staff Profile page, so every admin can reach it and not only super-admins", () => {
    const at = admin.indexOf('{tab === "profile" && (');
    expect(at, "the staff Profile tab block is missing").toBeGreaterThan(-1);
    const profile = admin.slice(at, at + 4000);
    expect(profile).toContain('data-testid="admin-passkey-card"');
    expect(profile).not.toContain("isSuperAdmin &&");
  });

  it("says plainly that enrolling ends code-based sign-in for that account", () => {
    expect(admin).toContain("Email codes are no longer accepted for your account");
  });
});

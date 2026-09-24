import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(__dirname, "..");
const queryClient = readFileSync(join(SRC, "lib", "queryClient.ts"), "utf8");
const adminApp = readFileSync(join(SRC, "AdminApp.tsx"), "utf8");

describe("the expiry is detected centrally", () => {
  it("broadcasts on ADMIN_2FA_REQUIRED, where every admin request already passes", () => {
    expect(queryClient).toMatch(/json\.code === "ADMIN_2FA_REQUIRED"/);
    expect(queryClient).toMatch(/new CustomEvent\("adminSessionExpired"/);
  });

  it("follows the pattern ACCOUNT_LOCKED already established", () => {
    const block = queryClient.slice(queryClient.indexOf("async function throwIfResNotOk"));
    expect(block.slice(0, 2600)).toMatch(/accountLocked/);
    expect(block.slice(0, 2600)).toMatch(/adminSessionExpired/);
  });

  it("fires before the error is thrown to the caller", () => {
    const block = queryClient.slice(queryClient.indexOf("async function throwIfResNotOk"));
    const dispatchAt = block.indexOf('adminSessionExpired');
    const throwAt = block.indexOf("throw new ApiError");
    expect(dispatchAt).toBeGreaterThan(-1);
    expect(throwAt).toBeGreaterThan(dispatchAt);
  });
});

describe("the admin console acts on it", () => {
  it("listens for the broadcast", () => {
    expect(adminApp).toMatch(/addEventListener\("adminSessionExpired"/);
  });

  it("removes the listener on unmount", () => {
    expect(adminApp).toMatch(/removeEventListener\("adminSessionExpired"/);
  });

  it("ends the session through the SAME path as a denied check", () => {
    expect(adminApp).toMatch(/function endAdminSession\(\): void/);
    const denied = adminApp.slice(adminApp.indexOf('if (adminState !== "denied") return;'));
    expect(denied.slice(0, 200)).toMatch(/endAdminSession\(\)/);
    const listener = adminApp.slice(adminApp.indexOf('addEventListener("adminSessionExpired"') - 300);
    expect(listener.slice(0, 400)).toMatch(/endAdminSession\(\)/);
  });

  it("clears every credential, including the bearer token", () => {
    const fn = adminApp.slice(
      adminApp.indexOf("function endAdminSession(): void"),
      adminApp.indexOf("function AdminProtectedRoute"),
    );
    for (const key of ["staffAccountId", "staffToken", "staffChallenge"]) {
      expect(fn, `${key} is not cleared`).toMatch(new RegExp(key));
    }
    expect(fn).toMatch(/window\.location\.replace\("\/admin-login"\)/);
  });

  it("survives storage being unavailable", () => {
    const fn = adminApp.slice(
      adminApp.indexOf("function endAdminSession(): void"),
      adminApp.indexOf("function AdminProtectedRoute"),
    );
    const catchAt = fn.indexOf("} catch {");
    const redirectAt = fn.indexOf("window.location.replace");
    expect(catchAt).toBeGreaterThan(-1);
    expect(redirectAt, "the redirect must sit outside the try/catch").toBeGreaterThan(catchAt);
  });
});

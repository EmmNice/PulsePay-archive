import { describe, expect, it } from "vitest";
import { isActive } from "./nav.js";

describe("isActive", () => {
  it("matches the root only exactly", () => {
    /*
     * A plain prefix match would make "/" match every route, lighting up every nav item at
     * once and telling the user they are in several places simultaneously.
     */
    expect(isActive("/", "/")).toBe(true);
    expect(isActive("/payments", "/")).toBe(false);
    expect(isActive("/developers", "/")).toBe(false);
  });

  it("matches a section exactly", () => {
    expect(isActive("/payments", "/payments")).toBe(true);
  });

  it("keeps the section active on a detail route", () => {
    // Viewing one payment must still show "Payments" as where you are.
    expect(isActive("/payments/pay_123", "/payments")).toBe(true);
  });

  it("does not match a different section that merely shares a prefix", () => {
    // "/payment_links" must not activate "/payments" — the boundary is the slash.
    expect(isActive("/payment_links", "/payments")).toBe(false);
    expect(isActive("/paymentsomething", "/payments")).toBe(false);
  });

  it("does not match an unrelated route", () => {
    expect(isActive("/customers", "/payments")).toBe(false);
  });
});

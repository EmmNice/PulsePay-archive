import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import path from "path";

const appSrc = readFileSync(path.resolve(__dirname, "../app.ts"), "utf8");
const webauthnSrc = readFileSync(path.resolve(__dirname, "../adminWebauthn.ts"), "utf8");

describe("CORS trusts the admin console origin", () => {
  it("names the current admin host, staff.pulsepay.com.ng", () => {
    expect(appSrc).toContain('"https://staff.pulsepay.com.ng"');
  });

  it("still names the old admin host so a cutover does not break mid-flight", () => {
    expect(appSrc).toContain('"https://admin.pulsepay.com.ng"');
  });

  it("keeps the customer origins alongside them", () => {
    expect(appSrc).toContain('"https://pulsepay.com.ng"');
    expect(appSrc).toContain('"https://www.pulsepay.com.ng"');
  });
  it("allows the idempotency header required by staff balance adjustments", () => {
    expect(appSrc).toContain("Idempotency-Key");
  });
});

describe("WebAuthn (admin second factor) binds to the admin console host", () => {
  it("defaults the production RP ID to staff.pulsepay.com.ng", () => {
    expect(webauthnSrc).toMatch(/ADMIN_WEBAUTHN_RP_ID.*"staff\.pulsepay\.com\.ng"/s);
  });

  it("defaults the production origin to https://staff.pulsepay.com.ng", () => {
    expect(webauthnSrc).toContain('"https://staff.pulsepay.com.ng"');
  });

  it("remains overridable by env so a future host move needs no code change", () => {
    expect(webauthnSrc).toContain("process.env.ADMIN_WEBAUTHN_RP_ID");
    expect(webauthnSrc).toContain("process.env.ADMIN_WEBAUTHN_ORIGIN");
  });
});

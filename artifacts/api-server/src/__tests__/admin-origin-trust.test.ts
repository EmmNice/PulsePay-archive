/**
 * The admin console's origin is trusted in code, on both the new and old hostnames.
 * ─────────────────────────────────────────────────────────────────────────────
 * The admin console moved to `staff.pulsepay.com.ng` (Cloudflare Pages). Two subsystems
 * are origin-bound and would silently reject the new host if it were not named:
 *
 *   1. CORS — the API accepts credentialed cross-origin requests only from origins in the
 *      allowlist. A missing entry surfaces as an opaque "failed to fetch" in the browser,
 *      not as anything naming CORS, so it is worth pinning.
 *   2. WebAuthn — a passkey/security-key second factor is bound to an exact RP ID + origin.
 *      A mismatch fails the second factor with an equally opaque browser error.
 *
 * Both are pinned in code (not left to a dashboard env var) for the same reason the
 * customer origins are: the set of credentialed callers of a payments API is a reviewable
 * fact, not a deployment setting. Env overrides still exist for a future move.
 *
 * `app.ts` builds an Express app at import time, so — like `cors-origin-normalisation.test.ts`
 * — this asserts against the source text rather than importing the live allowlist. The
 * WebAuthn defaults resolve to `localhost` under the test environment (isProduction=false),
 * so the production default is likewise checked in source.
 */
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
});

describe("WebAuthn (admin second factor) binds to the admin console host", () => {
  it("defaults the production RP ID to staff.pulsepay.com.ng", () => {
    // The RP ID is the bare host (no scheme), per the WebAuthn spec.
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

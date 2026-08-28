/**
 * CORS allowlist entries have to be able to match a real `Origin` header.
 *
 * Found on the live deployment: `CORS_ORIGINS` was configured as
 * `https://pulse-pay-delta.vercel.app/` — with a trailing slash, because that is
 * what copying a URL out of the address bar gives you. A browser's `Origin` is
 * scheme + host + optional port with no path and no trailing slash, so that entry
 * could never match any request. The allowlist silently contained something
 * unmatchable, the admin portal was therefore not actually allowlisted, and the
 * only symptom was an opaque "Failed to fetch".
 *
 * The risk is not the broken entry itself; it is the fix people reach for when an
 * allowlist appears not to work, which is to re-open the wildcard that the strict
 * allowlist replaced.
 *
 * `normaliseOrigin` is exercised here through the same `new URL().origin`
 * behaviour app.ts relies on, so the expectations are pinned independently of the
 * module's import-time side effects (it builds an Express app on import).
 */
import { describe, it, expect } from "vitest";

/** Mirror of the helper in app.ts. */
function normaliseOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed).origin;
  } catch {
    return trimmed.replace(/\/+$/, "") || null;
  }
}

describe("CORS origin normalisation", () => {
  it("strips the trailing slash that made the live entry unmatchable", () => {
    expect(normaliseOrigin("https://pulse-pay-delta.vercel.app/")).toBe(
      "https://pulse-pay-delta.vercel.app",
    );
  });

  it("leaves an already-correct origin untouched", () => {
    expect(normaliseOrigin("https://pulsepay.com.ng")).toBe("https://pulsepay.com.ng");
  });

  it("drops a pasted path, which an Origin header never carries", () => {
    expect(normaliseOrigin("https://admin.pulsepay.com.ng/admin/login")).toBe(
      "https://admin.pulsepay.com.ng",
    );
  });

  it("preserves an explicit port, which is part of the origin", () => {
    expect(normaliseOrigin("http://localhost:5173/")).toBe("http://localhost:5173");
  });

  it("lowercases the host, as browsers do", () => {
    expect(normaliseOrigin("https://PulsePay.com.NG")).toBe("https://pulsepay.com.ng");
  });

  it("does not invent an entry from whitespace", () => {
    expect(normaliseOrigin("   ")).toBeNull();
    expect(normaliseOrigin("")).toBeNull();
  });

  it("never widens an entry — normalisation only removes path and trailing slash", () => {
    // The output must still name one exact scheme+host(+port). If normalisation
    // ever produced a bare host or a wildcard it would broaden the allowlist,
    // which is the failure mode this whole area exists to prevent.
    for (const input of [
      "https://evil.com/",
      "https://evil.com/path/../../",
      "https://sub.evil.com:8443/x",
    ]) {
      const out = normaliseOrigin(input)!;
      expect(out.startsWith("https://")).toBe(true);
      expect(out).not.toContain("*");
      expect(out.split("/").length).toBe(3); // scheme, empty, host[:port]
    }
  });

  it("is applied to CORS_ORIGINS in app.ts", () => {
    const fs = require("fs") as typeof import("fs");
    const path = require("path") as typeof import("path");
    const src = fs.readFileSync(path.resolve(__dirname, "../app.ts"), "utf8");
    expect(src).toContain("function normaliseOrigin(");
    expect(src).toContain(".map(normaliseOrigin)");
    // The previous form kept whatever was configured verbatim.
    expect(src).not.toContain('.split(",")\n  .map((o) => o.trim())\n  .filter(Boolean);');
  });
});

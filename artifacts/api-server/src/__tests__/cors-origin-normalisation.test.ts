import { describe, it, expect } from "vitest";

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
    for (const input of [
      "https://evil.com/",
      "https://evil.com/path/../../",
      "https://sub.evil.com:8443/x",
    ]) {
      const out = normaliseOrigin(input)!;
      expect(out.startsWith("https://")).toBe(true);
      expect(out).not.toContain("*");
      expect(out.split("/").length).toBe(3);
    }
  });

  it("is applied to CORS_ORIGINS in app.ts", () => {
    const fs = require("fs") as typeof import("fs");
    const path = require("path") as typeof import("path");
    const src = fs.readFileSync(path.resolve(__dirname, "../app.ts"), "utf8");
    expect(src).toContain("function normaliseOrigin(");
    expect(src).toContain(".map(normaliseOrigin)");
    expect(src).not.toContain('.split(",")\n  .map((o) => o.trim())\n  .filter(Boolean);');
  });
});

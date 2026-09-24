import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { FlutterwaveError, isIndeterminateFlwError } = await import("../flutterwave.js");

describe("indeterminate vs definitive Flutterwave failures", () => {
  it("treats a 4xx rejection as DEFINITIVE (safe to refund)", () => {
    expect(isIndeterminateFlwError(new FlutterwaveError("Please enable IP Whitelisting", 400))).toBe(false);
    expect(isIndeterminateFlwError(new FlutterwaveError("Transaction not found", 400))).toBe(false);
    expect(isIndeterminateFlwError(new FlutterwaveError("bad item", 422))).toBe(false);
  });

  it("treats a network failure or a 5xx as INDETERMINATE (never refund on it)", () => {
    expect(isIndeterminateFlwError(new FlutterwaveError("request failed", 0))).toBe(true);
    expect(isIndeterminateFlwError(new FlutterwaveError("bad gateway", 502))).toBe(true);
    expect(isIndeterminateFlwError(new FlutterwaveError("unavailable", 503))).toBe(true);
  });

  it("treats an unknown error shape as indeterminate — never refund on a signal we don't understand", () => {
    expect(isIndeterminateFlwError(new Error("???"))).toBe(true);
    expect(isIndeterminateFlwError(null)).toBe(true);
  });
});

describe("the bill paths act on that distinction", () => {
  const strip = (s: string) => s.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, " ").replace(/^[ \t]*\/\/.*$/gm, " ");
  const BILLS = strip(readFileSync(join(import.meta.dirname, "..", "flutterwave-bills.ts"), "utf8"));
  const FLW = strip(readFileSync(join(import.meta.dirname, "..", "flutterwave.ts"), "utf8"));

  it("deliverBill refunds immediately on a definitive vend rejection", () => {
    expect(BILLS).toMatch(/if \(!isIndeterminateFlwError\(err\)\) \{\s*return doRefund\(/);
  });

  it("the status requery resolves a definitive 'not found' to FAILED instead of throwing", () => {
    expect(FLW).toMatch(/if \(!isIndeterminateFlwError\(err\)\) \{[\s\S]*?status: "FAILED"/);
  });
});

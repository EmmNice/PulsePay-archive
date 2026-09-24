import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROUTES = readFileSync(join(import.meta.dirname, "..", "routes", "routes.ts"), "utf8");

const CALLBACK = (() => {
  const start = ROUTES.indexOf('app.get("/api/flutterwave/callback"');
  expect(start, "callback route not found").toBeGreaterThan(-1);
  return ROUTES.slice(start, start + 3000);
})();

describe("the Flutterwave callback reads the provider's own reference param", () => {
  it("reads tx_ref", () => {
    expect(CALLBACK).toMatch(/req\.query\.tx_ref/);
  });

  it("reads tx_ref BEFORE the Paystack-shaped fallbacks", () => {
    const tx = CALLBACK.indexOf("req.query.tx_ref");
    const ref = CALLBACK.indexOf("req.query.reference");
    expect(tx).toBeGreaterThan(-1);
    if (ref > -1) expect(tx).toBeLessThan(ref);
  });

  it("does not read ONLY the Paystack names", () => {
    expect(CALLBACK).not.toMatch(/const ref =\s*\(req\.query\.reference \|\| req\.query\.trxref\)/);
  });

  it("still verifies server-side as the authority, not the status query param", () => {
    expect(CALLBACK).toContain("verifyCardPayment(ref)");
  });

  it("handles an explicit cancellation distinctly from a failure", () => {
    expect(CALLBACK).toMatch(/cancelled|canceled/);
  });
});

/**
 * The Flutterwave redirect callback must read Flutterwave's OWN reference parameter.
 *
 * ## The bug this pins
 *
 * `GET /api/flutterwave/callback` read `req.query.reference || req.query.trxref`. Those are
 * PAYSTACK's parameter names. Flutterwave appends `tx_ref`, `transaction_id` and `status` to the
 * redirect URL (their Standard/redirect documentation states this). So on every real Flutterwave
 * return `ref` was undefined, the route bounced to `?error=missing_reference`, and the wallet was
 * never credited — a customer paid and received nothing. This is asserted over the route source
 * because `routes.ts` cannot be booted in a unit test (it runs migrations and schedules cron on
 * import); the property that matters is which query key the callback reads, which is readable
 * directly.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROUTES = readFileSync(join(import.meta.dirname, "..", "routes", "routes.ts"), "utf8");

/** Just the callback handler, so an assertion cannot be satisfied by another route. */
const CALLBACK = (() => {
  const start = ROUTES.indexOf('app.get("/api/flutterwave/callback"');
  expect(start, "callback route not found").toBeGreaterThan(-1);
  // Wide enough to cover the reference read AND the server-side verify that follows it.
  return ROUTES.slice(start, start + 3000);
})();

describe("the Flutterwave callback reads the provider's own reference param", () => {
  it("reads tx_ref", () => {
    expect(CALLBACK).toMatch(/req\.query\.tx_ref/);
  });

  it("reads tx_ref BEFORE the Paystack-shaped fallbacks", () => {
    /*
     * Order matters: a Flutterwave return carries `tx_ref`, and if `reference`/`trxref` were read
     * first they would (correctly) be undefined and the `||` chain would still reach tx_ref — but
     * putting tx_ref first documents that this callback is Flutterwave's, and stops a future edit
     * from dropping it on the assumption the Paystack names suffice.
     */
    const tx = CALLBACK.indexOf("req.query.tx_ref");
    const ref = CALLBACK.indexOf("req.query.reference");
    expect(tx).toBeGreaterThan(-1);
    if (ref > -1) expect(tx).toBeLessThan(ref);
  });

  it("does not read ONLY the Paystack names", () => {
    // The exact broken expression: `req.query.reference || req.query.trxref` with no tx_ref.
    expect(CALLBACK).not.toMatch(/const ref =\s*\(req\.query\.reference \|\| req\.query\.trxref\)/);
  });

  it("still verifies server-side as the authority, not the status query param", () => {
    // The `status` query param is a hint; the credit decision comes from verifyCardPayment.
    expect(CALLBACK).toContain("verifyCardPayment(ref)");
  });

  it("handles an explicit cancellation distinctly from a failure", () => {
    expect(CALLBACK).toMatch(/cancelled|canceled/);
  });
});

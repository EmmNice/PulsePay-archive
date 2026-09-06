/**
 * `GET /api/vault/payouts` must be registered BEFORE `GET /api/vault/:id`.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ## The bug this exists to make impossible
 *
 * Express matches routes in REGISTRATION order, and `/api/vault/:id` matches the literal path
 * `/api/vault/payouts` just as happily as it matches `/api/vault/7`. The payouts list used to be
 * declared *after* it, so every request for it was answered by the `:id` handler, which did
 * `parseInt("payouts", 10)` → `NaN` → **HTTP 400 "Invalid vault id"**.
 *
 * One line of misordering disabled an entire money feature in the customer's hands. The cancel
 * route, the storage claim that restores the principal, the mobile pending panel and its
 * "Cancel withdrawal" button all existed and were tested — but the screen learns that a
 * withdrawal is pending *only* from this list, so it fell through to "This vault has been
 * closed." with no actions at all, while the email it had just sent told the customer to go and
 * tap a button that was never rendered. A 30-minute cancellation window that cannot be reached
 * is not a cancellation window.
 *
 * ## Why this is asserted at the source
 *
 * Express 5 removed the `:id(\\d+)` path-regex syntax that would otherwise have constrained the
 * parameter to digits and made the ordering irrelevant. Order is therefore the ONLY guard
 * available, and nothing about the code's appearance suggests that moving a route is dangerous —
 * the two declarations are three hundred lines apart and each reads perfectly well alone.
 *
 * Mounting the whole app to test this would need a database, a session and an authenticated
 * request, which is a great deal of machinery to discover a fact that is plainly visible in the
 * file. So the file is read and the two registration offsets are compared.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROUTES = readFileSync(join(__dirname, "..", "routes", "routes.ts"), "utf8");

/** Byte offset of a route registration, or -1. */
function offsetOf(needle: string): number {
  return ROUTES.indexOf(needle);
}

const PAYOUTS_LIST = `app.get("/api/vault/payouts"`;
const VAULT_BY_ID = `app.get("/api/vault/:id"`;
const CANCEL = `app.post("/api/vault/payouts/:id/cancel"`;

describe("vault route registration order", () => {
  it("both routes still exist", () => {
    expect(offsetOf(PAYOUTS_LIST), "GET /api/vault/payouts is gone").toBeGreaterThan(-1);
    expect(offsetOf(VAULT_BY_ID), "GET /api/vault/:id is gone").toBeGreaterThan(-1);
  });

  it("the payouts list is registered BEFORE the :id route", () => {
    /*
     * The whole point of the file. If this fails, the cancel button has silently disappeared
     * from every customer's vault screen and nothing else will tell you.
     */
    const list = offsetOf(PAYOUTS_LIST);
    const byId = offsetOf(VAULT_BY_ID);
    expect(
      list,
      'GET /api/vault/payouts must be declared before GET /api/vault/:id, or the ":id" handler ' +
        'swallows it and answers 400 "Invalid vault id" — which removes the Cancel withdrawal ' +
        "button from the mobile vault screen entirely.",
    ).toBeLessThan(byId);
  });

  it("the :id handler still rejects a non-numeric id, so a future shadowing fails loudly", () => {
    /*
     * Kept as a second line of defence rather than removed. If the ordering is ever broken
     * again, a 400 with a clear message is far easier to diagnose than a handler that coerced
     * "payouts" into some vault id and returned somebody's data.
     */
    expect(ROUTES).toContain('res.status(400).json({ message: "Invalid vault id" })');
  });

  it("the cancel route is a POST on a 3-segment path, so no GET :id route can shadow it", () => {
    /*
     * Explains why cancellation itself was never broken — only the list that reveals it. Pinned
     * so that converting cancel to a GET, or adding `app.post("/api/vault/:id")`, is a visible
     * decision rather than an accident.
     */
    expect(offsetOf(CANCEL)).toBeGreaterThan(-1);
    expect(ROUTES).not.toContain(`app.post("/api/vault/:id")`);
  });

  it("no route is registered twice, which is how a botched move leaves a dead duplicate", () => {
    /*
     * Moving a route means deleting it in one place and adding it in another. A half-finished
     * move leaves two registrations, and the FIRST wins — so the corrected one would be
     * unreachable and the symptom identical to the original bug.
     */
    for (const route of [PAYOUTS_LIST, VAULT_BY_ID, CANCEL]) {
      const count = ROUTES.split(route).length - 1;
      expect(count, `${route} is registered ${count} times`).toBe(1);
    }
  });
});

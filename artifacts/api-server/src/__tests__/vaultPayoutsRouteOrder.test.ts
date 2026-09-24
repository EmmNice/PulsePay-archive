import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROUTES = readFileSync(join(__dirname, "..", "routes", "routes.ts"), "utf8");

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
    expect(ROUTES).toContain('res.status(400).json({ message: "Invalid vault id" })');
  });

  it("the cancel route is a POST on a 3-segment path, so no GET :id route can shadow it", () => {
    expect(offsetOf(CANCEL)).toBeGreaterThan(-1);
    expect(ROUTES).not.toContain(`app.post("/api/vault/:id")`);
  });

  it("no route is registered twice, which is how a botched move leaves a dead duplicate", () => {
    for (const route of [PAYOUTS_LIST, VAULT_BY_ID, CANCEL]) {
      const count = ROUTES.split(route).length - 1;
      expect(count, `${route} is registered ${count} times`).toBe(1);
    }
  });
});

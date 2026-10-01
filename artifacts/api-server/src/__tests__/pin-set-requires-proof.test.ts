// Setting a transaction PIN needs proof the session alone does not give.
//
// ## What this is defending
//
// The PIN is the second factor on every money-out route: `checkPinForDebit` refuses any debit from an
// account with no PIN (PIN_SETUP_REQUIRED). That held. The gap was beside it. `/api/user/pin/set` asked
// for the current PIN only when one existed, so for an account WITHOUT a PIN — every new customer who
// skipped setup — a valid session was enough to choose the PIN. Anyone who got hold of that session (an
// unlocked phone, a copied cookie) could set their own PIN and then pass the gate that was meant to stop
// them.
//
// The same was true after a forced reset. An admin clearing a PIN after a lockout, or a reported device
// compromise, left the account on the "first PIN" path: no proof, and no transfer pause either.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { pinSetRequirement } = await import("../pin.js");

const ROUTES = readFileSync(join(__dirname, "../routes/routes.ts"), "utf8");
const handler = (): string => {
  const at = ROUTES.indexOf('app.post("/api/user/pin/set"');
  expect(at, "the PIN-set route moved").toBeGreaterThan(-1);
  return ROUTES.slice(at, ROUTES.indexOf("\n  app.", at + 10));
};

describe("what must be proved to set a PIN", () => {
  it("changing a known PIN needs the current PIN, and pauses transfers", () => {
    expect(pinSetRequirement({ hasExistingPin: true, forcesPinReset: false, hasPassword: true })).toEqual({
      proof: "CURRENT_PIN",
      holdReason: "PIN_CHANGED",
    });
  });

  it("a FIRST PIN needs the account password — the session is not enough", () => {
    expect(pinSetRequirement({ hasExistingPin: false, forcesPinReset: false, hasPassword: true }).proof).toBe(
      "PASSWORD",
    );
  });

  it("a first PIN does not pause transfers, so a new customer is not made to wait", () => {
    expect(
      pinSetRequirement({ hasExistingPin: false, forcesPinReset: false, hasPassword: true }).holdReason,
    ).toBeNull();
  });

  it("a PIN cleared by a forced reset needs the password AND pauses transfers", () => {
    // An admin reset clears the hash, so this used to look exactly like a first PIN: no proof, no pause.
    // The pause is a CHANGE pause — proven in this session, so this session survives and others end.
    expect(pinSetRequirement({ hasExistingPin: false, forcesPinReset: true, hasPassword: true })).toEqual({
      proof: "PASSWORD",
      holdReason: "PIN_CHANGED",
    });
  });

  it("a forced reset that kept the old hash (device compromise) still needs the password, not the old PIN", () => {
    // The old PIN is the thing that may be compromised; proving it proves nothing.
    expect(pinSetRequirement({ hasExistingPin: true, forcesPinReset: true, hasPassword: true })).toEqual({
      proof: "PASSWORD",
      holdReason: "PIN_CHANGED",
    });
  });

  it("an account with no password is sent to the emailed-code reset, never let through", () => {
    for (const forcesPinReset of [false, true]) {
      expect(pinSetRequirement({ hasExistingPin: false, forcesPinReset, hasPassword: false }).proof).toBe(
        "EMAIL_CODE",
      );
    }
  });

  it("never lets a PIN be set with no proof at all", () => {
    for (const hasExistingPin of [false, true]) {
      for (const forcesPinReset of [false, true]) {
        for (const hasPassword of [false, true]) {
          const { proof } = pinSetRequirement({ hasExistingPin, forcesPinReset, hasPassword });
          expect(["CURRENT_PIN", "PASSWORD", "EMAIL_CODE"]).toContain(proof);
        }
      }
    }
  });
});

describe("the route enforces it", () => {
  it("decides through pinSetRequirement rather than its own branching", () => {
    expect(handler()).toContain("pinSetRequirement({");
  });

  it("checks the password against the stored hash before setting the PIN", () => {
    const body = handler();
    const check = body.indexOf("bcrypt.compare(password, u.passwordHash)");
    const set = body.indexOf("await setTransferPin(userId, pin)");
    expect(check).toBeGreaterThan(-1);
    expect(set).toBeGreaterThan(-1);
    expect(check, "the password must be checked before the PIN is written").toBeLessThan(set);
  });

  it("refuses a missing or wrong password with a code the clients can act on", () => {
    const body = handler();
    expect(body).toContain('"PASSWORD_REQUIRED"');
    expect(body).toContain('"WRONG_PASSWORD"');
    expect(body).toContain('"PIN_SET_EMAIL_CODE_REQUIRED"');
    expect(body).toContain('"pin_set_password_rejected"');
  });

  it("is rate limited, so the password check cannot be used to guess the password", () => {
    const line = ROUTES.slice(ROUTES.indexOf('app.post("/api/user/pin/set"'));
    expect(line.slice(0, line.indexOf("async"))).toContain("financialLimiter");
  });

  it("applies the transfer pause the requirement asks for", () => {
    const body = handler();
    expect(body).toContain("if (requirement.holdReason)");
    expect(body).toContain("TRANSFER_HOLD_REASON.PIN_CHANGED");
    expect(body).toContain("currentSid:");
    // PIN_RESET is reserved for the emailed-code recovery, which trusts no session.
    expect(body).not.toContain("TRANSFER_HOLD_REASON.PIN_RESET");
  });
});

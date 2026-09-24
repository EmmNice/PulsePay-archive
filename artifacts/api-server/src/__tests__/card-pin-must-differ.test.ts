import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describePinWeakness, isWeakPin, CARD_PIN_MUST_DIFFER_MESSAGE } from "@workspace/pin-policy";

const ROUTES = readFileSync(join(import.meta.dirname, "..", "routes", "routes.ts"), "utf8");

function cardPinSetHandler(): string {
  const at = ROUTES.indexOf('app.post("/api/cards/:cardId/pin/set"');
  expect(at).toBeGreaterThan(-1);
  const end = ROUTES.indexOf('app.post("/api/cards/:cardId/pin/verify"', at);
  expect(end).toBeGreaterThan(at);
  return ROUTES.slice(at, end);
}

describe("the card PIN must differ from the transaction PIN", () => {
  it("compares against the stored hash, not the submitted transferPin", () => {
    const handler = cardPinSetHandler();
    expect(handler).toContain("transferPinHash");
    expect(handler).toMatch(/bcrypt\.compare\(\s*pin\s*,\s*pinOwner\??\.transferPinHash\s*\)/);
  });

  it("does not compare the two plaintext values, which biometrics would bypass", () => {
    const handler = cardPinSetHandler();
    expect(handler).not.toMatch(/pin\s*===\s*transferPin/);
    expect(handler).not.toMatch(/transferPin\s*===\s*pin/);
  });

  it("refuses with its own code and the shared message", () => {
    const handler = cardPinSetHandler();
    expect(handler).toContain("CARD_PIN_SAME_AS_TRANSACTION_PIN");
    expect(handler).toContain("CARD_PIN_MUST_DIFFER_MESSAGE");
  });

  it("runs the check AFTER the authorisation gate, never before", () => {
    const handler = cardPinSetHandler();
    const gate = handler.indexOf("checkPinForDebit");
    const check = handler.indexOf("CARD_PIN_SAME_AS_TRANSACTION_PIN");
    expect(gate).toBeGreaterThan(-1);
    expect(check).toBeGreaterThan(gate);
  });

  it("records the near miss so a spike in it is visible", () => {
    expect(cardPinSetHandler()).toContain("card_pin_rejected_same_as_transfer_pin");
  });

  it("writes nothing when it refuses", () => {
    const handler = cardPinSetHandler();
    const refusal = handler.indexOf("CARD_PIN_SAME_AS_TRANSACTION_PIN");
    const update = handler.indexOf("cardPinHash: hash");
    expect(update).toBeGreaterThan(refusal);
  });
});

describe("weak PINs are advised against, not refused", () => {
  it("the card-PIN response carries the advisory", () => {
    expect(cardPinSetHandler()).toContain("weakPinWarning: describePinWeakness(pin)");
  });

  it("a weak PIN is still accepted", () => {
    const handler = cardPinSetHandler();
    expect(handler).not.toMatch(/isWeakPin\([\s\S]{0,40}\)\s*\)\s*\{[\s\S]{0,200}res\.status\(400\)/);
  });

  it.each([
    ["four of the same digit", "0000"],
    ["an ascending run", "1234"],
    ["a descending run", "9876"],
    ["a repeated pair", "1212"],
  ])("flags %s", (_label, pin) => {
    expect(isWeakPin(pin)).toBe(true);
    expect(describePinWeakness(pin)).toBeTruthy();
  });

  it.each([["4820"], ["7391"], ["6053"]])("does not flag %s", (pin) => {
    expect(describePinWeakness(pin)).toBeNull();
  });

  it.each([["1994"], ["1990"], ["2024"], ["1930"], ["2035"]])(
    "no longer comments on %s, because a year is not our call",
    (pin) => {
      expect(isWeakPin(pin)).toBe(false);
      expect(describePinWeakness(pin)).toBeNull();
    },
  );
});

describe("the shared policy is the single source of the wording", () => {
  it("names both PINs and says where each is used", () => {
    expect(CARD_PIN_MUST_DIFFER_MESSAGE).toMatch(/card PIN/i);
    expect(CARD_PIN_MUST_DIFFER_MESSAGE).toMatch(/transaction PIN/i);
    expect(CARD_PIN_MUST_DIFFER_MESSAGE).toMatch(/ATM|terminal/i);
  });

  it("both clients import the policy rather than restating it", () => {
    const web = readFileSync(
      join(import.meta.dirname, "..", "..", "..", "pulsepay-web", "src", "pages", "VirtualCards.tsx"),
      "utf8",
    );
    const mobilePolicy = readFileSync(
      join(import.meta.dirname, "..", "..", "..", "pulsepay-mobile", "lib", "pinPolicy.ts"),
      "utf8",
    );
    expect(web).toContain('from "@workspace/pin-policy"');
    expect(mobilePolicy).toContain("@workspace/pin-policy");
  });
});

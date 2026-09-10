/**
 * A card PIN may never be the transaction PIN, and the check cannot be skipped.
 *
 * ## Why this rule exists
 *
 * It is a blast-radius rule, not a strength rule. The transaction PIN authorises
 * money leaving the wallet — transfers, card funding, withdrawals. The card PIN gets
 * typed into ATM keypads and handed to POS terminals in shops. Setting them the same
 * means every terminal the customer ever taps has been given the code that moves
 * their money, so a skimmer at a filling station becomes a wallet compromise rather
 * than a card compromise.
 *
 * The app already warns, in standing copy on the card-PIN screen, that the two are
 * different secrets — but nothing stopped a customer entering the same digits, and
 * the server accepted it silently.
 *
 * ## The part that is easy to get wrong
 *
 * The comparison MUST be against the stored hash, not against `req.body.transferPin`.
 * `checkPinForDebit` accepts a biometric grant or a passkey assertion in place of the
 * PIN, so on those paths `transferPin` is absent — and a plaintext comparison would
 * silently pass. That is precisely the shape of the `if (transferPin) { ... }` bug
 * this same route already had once, where an authorisation gate could be switched off
 * by omitting a field. So this file pins the bcrypt comparison specifically.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describePinWeakness, isWeakPin, CARD_PIN_MUST_DIFFER_MESSAGE } from "@workspace/pin-policy";

const ROUTES = readFileSync(join(import.meta.dirname, "..", "routes", "routes.ts"), "utf8");

/** The card-PIN-set handler only, so assertions cannot pass on some other route. */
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
    // The chosen card PIN compared against the transaction PIN's stored hash.
    expect(handler).toMatch(/bcrypt\.compare\(\s*pin\s*,\s*pinOwner\??\.transferPinHash\s*\)/);
  });

  it("does not compare the two plaintext values, which biometrics would bypass", () => {
    /*
     * `pin === transferPin` looks equivalent and is not: it passes whenever the
     * customer authorised with Face ID or a passkey, because then `transferPin` is
     * undefined and the comparison is trivially false.
     */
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
    /*
     * Ordering matters for disclosure. Answering "that is your transaction PIN"
     * before the caller has proved anything would turn this route into an oracle
     * that confirms a guessed transaction PIN without spending a PIN attempt.
     */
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
    // The refusal must return before the hash-and-update, or the rule is decorative.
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
    /*
     * Deliberate. Refusing would mean rejecting a PIN a customer may already have
     * set through another path, and would make the rule differ between platforms —
     * the reasoning recorded in @workspace/pin-policy. So the handler must not
     * return early on weakness.
     */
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
      /*
       * `["a birth year", "1994"]` was in the flagged list above. Removed on instruction — the owner's
       * words were "I saw I cant use my year as pin that not proper we don't have to decided that".
       *
       * The rule was ADVISORY, never a refusal, so its only effect was a warning banner on the screen
       * where somebody was choosing a PIN — and on the card-PIN screen it sat above two explanatory
       * panels and helped push the keypad off the bottom of the display. It also flagged 1900–2035,
       * which is 136 of the 10,000 possible PINs.
       *
       * Asserted as an inversion rather than deleted, so the removal is deliberate and visible instead
       * of being quietly reintroduced by somebody reading the old reasoning.
       */
      expect(isWeakPin(pin)).toBe(false);
      expect(describePinWeakness(pin)).toBeNull();
    },
  );
});

describe("the shared policy is the single source of the wording", () => {
  it("names both PINs and says where each is used", () => {
    // A refusal that does not explain the difference just reads as a broken form.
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

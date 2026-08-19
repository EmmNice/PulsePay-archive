/**
 * The account name is resolved by typing, and the copy says only useful things.
 *
 * ## What was wrong
 *
 * Two complaints about the same field.
 *
 * 1. On the bank-transfer flow, entering a number produced "This isn't a PulsePay
 *    account. Choose the recipient's bank and we'll confirm the account name." The
 *    customer had just chosen Bank Transfer, so the first sentence told them
 *    nothing and read as a rejection of the number they had typed.
 * 2. The name only appeared when the stars aligned, and the customer's own words
 *    were: "make sure when account number is been added it automatically bring out
 *    name and bank." Nothing should have to be pressed.
 *
 * So: the neutral case says what is still needed and nothing about what the
 * account is not; a PulsePay match is offered as the better route rather than
 * announced as a fact; and the lookup fires off the keystrokes, debounced, because
 * `/api/transfers/resolve-account` is rate-limited by `accountLookupLimiter` and
 * every provider name enquiry is billable.
 *
 * Source-level, matching this directory's convention — see the note in
 * `transfer-internal-account-routing.test.ts`, whose behaviour this must not break.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const WEB = readFileSync(join(import.meta.dirname, "..", "pages", "Transfer.tsx"), "utf8");
const MOBILE_ROOT = join(import.meta.dirname, "..", "..", "..", "pulsepay-mobile", "app");
const MOBILE_EXTERNAL = readFileSync(join(MOBILE_ROOT, "send-external.tsx"), "utf8");
const MOBILE_INTERNAL = readFileSync(join(MOBILE_ROOT, "send-internal.tsx"), "utf8");

const SCREENS: [string, string][] = [
  ["web Transfer", WEB],
  ["mobile send-external", MOBILE_EXTERNAL],
  ["mobile send-internal", MOBILE_INTERNAL],
];

describe("the lookup runs on its own", () => {
  it.each(SCREENS)("%s resolves through /resolve-account, not a manual verify step", (_n, src) => {
    expect(src).toContain("/api/transfers/resolve-account");
  });

  it.each(SCREENS)("%s debounces so typing cannot spam a rate-limited endpoint", (_n, src) => {
    // 500ms. Long enough to absorb a corrected last digit, short enough that the
    // name appears while the customer is still looking at the field.
    expect(src).toMatch(/setTimeout\([\s\S]{0,200}?,\s*500\)/);
  });

  it.each(SCREENS)("%s does not fire before the number is complete", (_n, src) => {
    // A partial number cannot resolve, so asking is a wasted billable call.
    expect(src).toMatch(/length !== 10|\{10\}/);
  });

  it("web re-runs when either the number or the chosen bank changes", () => {
    // The name belongs to the pair. The same digits at another bank are another
    // account, and the previous name must not survive the change.
    expect(WEB).toContain("}, [accountNumber, selectedBank]);");
  });

  it("mobile re-runs when either the number or the chosen bank changes", () => {
    expect(MOBILE_EXTERNAL).toContain("}, [accountNumber, bankCode]);");
  });
});

describe("the external flow does not comment on what the account is not", () => {
  it.each([
    ["web Transfer", WEB],
    ["mobile send-external", MOBILE_EXTERNAL],
  ])("%s never renders the 'isn't a PulsePay account' phrasing", (_n, src) => {
    expect(src).not.toMatch(/isn't a PulsePay account/i);
    expect(src).not.toMatch(/is not a PulsePay account/i);
  });

  it.each([
    ["web Transfer", WEB],
    ["mobile send-external", MOBILE_EXTERNAL],
  ])("%s asks for the bank instead", (_n, src) => {
    expect(src).toContain("Select the recipient's bank and we'll confirm the account name.");
  });

  it.each([
    ["web Transfer", WEB],
    ["mobile send-external", MOBILE_EXTERNAL],
  ])("%s offers the free route rather than stating a fact about the account", (_n, src) => {
    expect(src).toContain("This is a PulsePay account — send instantly and free instead?");
    // The old wording, which described the account and buried the benefit.
    expect(src).not.toContain("PulsePay account — instant and free.");
  });
});

describe("a lookup that fails leaves the customer able to act", () => {
  it.each(SCREENS)("%s keeps the reason on screen with a retry", (_n, src) => {
    // Not a toast alone: a toast disappears and takes the only explanation for an
    // empty account-name field with it.
    expect(src).toMatch(/resolveError/);
    expect(src).toMatch(/Try again|retryResolve/);
  });

  it.each(SCREENS)("%s says the lookup is running", (_n, src) => {
    expect(src).toContain("Checking account name…");
  });
});

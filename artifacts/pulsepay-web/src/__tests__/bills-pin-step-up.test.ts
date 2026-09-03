/**
 * Every bill flow collects a transaction PIN, on both platforms.
 *
 * ## What was wrong
 *
 * Airtime, data, electricity and cable all sit behind `requirePinForDebit` on the
 * server. Not one of the eight screens — four flows × two platforms — collected a
 * PIN or sent one. So every purchase was refused with `PIN_REQUIRED`, and:
 *
 *   - mobile printed the server's "Your transaction PIN is required." into the same
 *     red inline slot it uses for "Enter a valid phone number", so a mandatory
 *     security step-up looked like a form validation error with nothing to correct;
 *   - web turned it into a FAILED RECEIPT — a receipt for a payment that never left
 *     the browser.
 *
 * The reporter's words were "the pin UI is not appearing when you want to make
 * transactions". Those four bills could not be paid at all.
 *
 * ## Why the gap survived
 *
 * The server side is tested exhaustively — `security-hardening.test.ts` asserts all
 * four routes carry `requirePinForDebit`, and that test's own comment records an
 * earlier hole in the same place. But nothing asserted the CLIENT could satisfy the
 * gate. The mobile biometric test enumerates "the four money-out screens" and lists
 * only the card and transfer screens, so the bills screens were never in scope
 * anywhere. That asymmetry is exactly how a gate gets hardened server-side while
 * four screens are left unable to pass it.
 *
 * Source-level, matching this directory's convention.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const WEB_PAGES = join(import.meta.dirname, "..", "pages");
const MOBILE_APP = join(import.meta.dirname, "..", "..", "..", "pulsepay-mobile", "app");

const read = (p: string) => readFileSync(p, "utf8");

const WEB_BILLS: [string, string][] = [
  ["Airtime", read(join(WEB_PAGES, "Airtime.tsx"))],
  ["DataTopup", read(join(WEB_PAGES, "DataTopup.tsx"))],
  ["Electricity", read(join(WEB_PAGES, "Electricity.tsx"))],
  ["CableTV", read(join(WEB_PAGES, "CableTV.tsx"))],
];

const MOBILE_BILLS: [string, string][] = [
  ["airtime", read(join(MOBILE_APP, "airtime.tsx"))],
  ["data-plans", read(join(MOBILE_APP, "data-plans.tsx"))],
  ["electricity", read(join(MOBILE_APP, "electricity.tsx"))],
  ["cable", read(join(MOBILE_APP, "cable.tsx"))],
];

describe("web bill flows have a PIN step", () => {
  it.each(WEB_BILLS)("%s has a \"pin\" step in its step union", (_n, src) => {
    // Without this the page goes review -> processing -> mutate, which is the bug.
    expect(src).toMatch(/type \w+Step =[^;]*"pin"/);
  });

  it.each(WEB_BILLS)("%s mounts PinVerifyModal on that step", (_n, src) => {
    expect(src).toContain("PinVerifyModal");
    expect(src).toMatch(/step === "pin"/);
  });

  it.each(WEB_BILLS)("%s forwards the pin with the debit, not in a separate call", (_n, src) => {
    // Sent WITH the request: one attempt spent per real attempt. A separate
    // verify-then-debit spends two and lets the two disagree.
    expect(src).toContain("...(auth.pin ? { pin: auth.pin } : {})");
  });

  it.each(WEB_BILLS)("%s accepts a passkey grant as the alternative to the pin", (_n, src) => {
    expect(src).toContain("webauthnAuthorization");
    expect(src).toContain("onWebauthnAuthorized");
  });

  it.each(WEB_BILLS)("%s offers PIN setup rather than a keypad the server must refuse", (_n, src) => {
    // PIN_SETUP_REQUIRED means there is no PIN at all; a keypad cannot satisfy it.
    expect(src).toContain("PinSetupModal");
    expect(src).toContain("PIN_SETUP_REQUIRED");
  });

  it.each(WEB_BILLS)("%s keeps a wrong pin on the keypad instead of issuing a failure receipt", (_n, src) => {
    // A mistyped PIN debited nothing, so a failure receipt for it would be both
    // wrong and alarming.
    expect(src).toContain('"WRONG_PIN"');
    expect(src).toContain("setPinAttemptsLeft");
  });

  it.each(WEB_BILLS)("%s closes the keypad when the account is locked", (_n, src) => {
    // Every further entry is refused before it is compared, which teaches the
    // customer their correct PIN is wrong.
    expect(src).toContain('"ACCOUNT_LOCKED"');
  });
});

describe("mobile bill flows have a PIN step", () => {
  it.each(MOBILE_BILLS)("%s gates the debit behind a PIN step", (_n, src) => {
    /*
     * The four mobile bill flows moved from a full-screen `step === 'pin'` route to an
     * IN-SHEET PIN: `CheckoutSheet` switches to PIN mode on "Confirm & Pay" and fires on
     * the fourth digit. The property being protected is unchanged — a debit cannot be
     * reached without a PIN or a biometric grant — so it is asserted against the sheet
     * rather than against the deleted route.
     */
    expect(src).toContain("CheckoutSheet");
    expect(src).toContain("onAuthorize");
  });

  it.each(MOBILE_BILLS)("%s forwards the pin with the debit", (_n, src) => {
    expect(src).toContain("...(pin ? { pin } : {})");
  });

  it.each(MOBILE_BILLS)("%s accepts a biometric grant as the alternative", (_n, src) => {
    expect(src).toContain("biometricAuthorization");
    expect(src).toContain("onBiometricAuthorized");
  });

  it.each(MOBILE_BILLS)("%s routes gate failures through describePinOutcome", (_n, src) => {
    // One shared branching function, so four screens cannot disagree about what
    // WRONG_PIN / PIN_SETUP_REQUIRED / ACCOUNT_LOCKED mean.
    expect(src).toContain("describePinOutcome");
    expect(src).toContain("outcome.keepPinOpen");
  });

  it.each(MOBILE_BILLS)("%s does not submit from the validation handler", (_n, src) => {
    /*
     * The submit path must be reachable only from the authorisation step. If a screen
     * posted straight from its Buy/Pay handler it would bypass the keypad entirely and
     * reproduce the original bug, so the handler is required to hand over — now by
     * opening the review sheet, which is what owns the PIN.
     */
    expect(src).toMatch(/setReviewOpen\(true\)/);
    // And the submit is only ever wired to the sheet's authorise callbacks.
    expect(src).toMatch(/onAuthorize=\{\(pin\) =>/);
  });
});

describe("the PIN travels with the purchase, never verified separately", () => {
  it.each([...WEB_BILLS, ...MOBILE_BILLS])("%s does not call a standalone verify endpoint", (_n, src) => {
    /*
     * `/api/pin/verify` exists, but using it here would spend one attempt proving
     * the PIN and then another inside the debit's own gate — two round trips that
     * can disagree about whether anything happened. `PinStepUp`'s docblock names
     * this exact failure: "funding failed with PIN_REQUIRED even when the customer
     * typed the right PIN".
     */
    expect(src).not.toContain("/api/pin/verify");
  });
});

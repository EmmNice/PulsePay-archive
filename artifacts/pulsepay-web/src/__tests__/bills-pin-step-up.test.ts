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
    expect(src).toMatch(/type \w+Step =[^;]*"pin"/);
  });

  it.each(WEB_BILLS)("%s mounts PinVerifyModal on that step", (_n, src) => {
    expect(src).toContain("PinVerifyModal");
    expect(src).toMatch(/step === "pin"/);
  });

  it.each(WEB_BILLS)("%s forwards the pin with the debit, not in a separate call", (_n, src) => {
    expect(src).toContain("...(auth.pin ? { pin: auth.pin } : {})");
  });

  it.each(WEB_BILLS)("%s accepts a passkey grant as the alternative to the pin", (_n, src) => {
    expect(src).toContain("webauthnAuthorization");
    expect(src).toContain("onWebauthnAuthorized");
  });

  it.each(WEB_BILLS)("%s offers PIN setup rather than a keypad the server must refuse", (_n, src) => {
    expect(src).toContain("PinSetupModal");
    expect(src).toContain("PIN_SETUP_REQUIRED");
  });

  it.each(WEB_BILLS)("%s keeps a wrong pin on the keypad instead of issuing a failure receipt", (_n, src) => {
    expect(src).toContain('"WRONG_PIN"');
    expect(src).toContain("setPinAttemptsLeft");
  });

  it.each(WEB_BILLS)("%s closes the keypad when the account is locked", (_n, src) => {
    expect(src).toContain('"ACCOUNT_LOCKED"');
  });
});

describe("mobile bill flows have a PIN step", () => {
  it.each(MOBILE_BILLS)("%s gates the debit behind a PIN step", (_n, src) => {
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
    expect(src).toContain("describePinOutcome");
    expect(src).toContain("outcome.keepPinOpen");
  });

  it.each(MOBILE_BILLS)("%s does not submit from the validation handler", (_n, src) => {
    expect(src).toMatch(/setReviewOpen\(true\)/);
    expect(src).toMatch(/onAuthorize=\{\(pin\) =>/);
  });
});

describe("the PIN travels with the purchase, never verified separately", () => {
  it.each([...WEB_BILLS, ...MOBILE_BILLS])("%s does not call a standalone verify endpoint", (_n, src) => {
    expect(src).not.toContain("/api/pin/verify");
  });
});

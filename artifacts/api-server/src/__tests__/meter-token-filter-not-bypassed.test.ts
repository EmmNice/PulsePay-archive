import fs from "fs";
import path from "path";

import { describe, it, expect } from "vitest";

import { billPaidEmailHtml } from "../email";

const source = fs
  .readFileSync(path.resolve(__dirname, "../routes/routes.ts"), "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/^[ \t]*\/\/.*$/gm, "");

const REPORTED = "Token : 0000-0000-0000-0000-0000 | BONUS : 0000-0000-0000-0000-0000";

describe("the electricity route hands the raw provider value only to code that parses it", () => {
  it("never gives the raw value to the API response the app renders verbatim", () => {
    expect(source).not.toMatch(/billPurchaseResponse\([^)]*token:\s*delivery\.token/);
    expect(source).toMatch(/billPurchaseResponse\(transaction\.id,\s*providerStatus,\s*\{\s*token:\s*tokenToStore\s*,/);
  });

  it("reads the raw value in exactly three places, every one of which parses it", () => {
    const raw = source.match(/delivery\.token/g) ?? [];
    expect(raw).toHaveLength(3);
    expect(source).toContain("meterTokenToStore(delivery.token)");
    expect(source).toMatch(/billPaidEmailHtml\(\{[^}]*token:\s*delivery\.token/);
  });

  it("tells the app which kind of absence it is", () => {
    expect(source).toContain("parseMeterToken(delivery.token)");
    expect(source).toMatch(/tokenPending:\s*tokenParts\.placeholder/);
  });

  it("still writes the column only when there is something usable", () => {
    expect(source).toMatch(/if\s*\(tokenToStore\)\s*\{/);
  });
});

describe("the receipt email explains a placeholder rather than printing it", () => {
  it("prints no zeros, and says the token has not been issued yet", () => {
    const html = billPaidEmailHtml({
      firstName: "Ada",
      type: "Electricity",
      amount: 1000,
      description: "Electricity Bill (IKEDC) for Meter: 04123456789",
      newBalance: 500,
      token: REPORTED,
    });
    expect(html).not.toContain("0000");
    expect(html).not.toContain("Bonus token");
    expect(html).toContain("has not issued your token yet");
  });

  it("says nothing at all when the provider sent nothing at all", () => {
    const html = billPaidEmailHtml({
      firstName: "Ada",
      type: "Electricity",
      amount: 1000,
      description: "Electricity Bill (IKEDC) for Meter: 04123456789",
      newBalance: 500,
      token: null,
    });
    expect(html).not.toContain("Your meter token");
  });

  it("still shows a real token, and its bonus", () => {
    const html = billPaidEmailHtml({
      firstName: "Ada",
      type: "Electricity",
      amount: 1000,
      description: "Electricity Bill (IKEDC) for Meter: 04123456789",
      newBalance: 500,
      token: "1111-2222 | 3333-4444",
    });
    expect(html).toContain("Your meter token");
    expect(html).toContain("1111-2222");
    expect(html).toContain("Bonus token");
    expect(html).toContain("3333-4444");
  });

  it("keeps a real token that merely contains long runs of zeros", () => {
    const html = billPaidEmailHtml({
      firstName: "Ada",
      type: "Electricity",
      amount: 1000,
      description: "Electricity Bill (IKEDC) for Meter: 04123456789",
      newBalance: 500,
      token: "0000-1234-0000-5678",
    });
    expect(html).toContain("0000-1234-0000-5678");
  });
});

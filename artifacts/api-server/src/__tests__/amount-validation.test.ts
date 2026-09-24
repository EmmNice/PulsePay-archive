import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decimalPlacesOf } from "../money";

describe("decimalPlacesOf", () => {
  it("counts nothing for whole numbers", () => {
    expect(decimalPlacesOf(10)).toBe(0);
    expect(decimalPlacesOf("10")).toBe(0);
    expect(decimalPlacesOf("1000")).toBe(0);
  });

  it("counts one and two places", () => {
    expect(decimalPlacesOf("10.5")).toBe(1);
    expect(decimalPlacesOf(10.5)).toBe(1);
    expect(decimalPlacesOf("10.99")).toBe(2);
    expect(decimalPlacesOf(10.99)).toBe(2);
  });

  it("ignores trailing zeros, which carry no precision anybody meant", () => {
    expect(decimalPlacesOf("10.50")).toBe(1);
    expect(decimalPlacesOf("10.500")).toBe(1);
    expect(decimalPlacesOf("10.00")).toBe(0);
    expect(decimalPlacesOf("10.990")).toBe(2);
  });

  it("catches the amounts that would be silently rounded", () => {
    expect(decimalPlacesOf("10.999")).toBe(3);
    expect(decimalPlacesOf(10.999)).toBe(3);
    expect(decimalPlacesOf("10.994")).toBe(3);
    expect(decimalPlacesOf("0.001")).toBe(3);
    expect(decimalPlacesOf("1.23456789")).toBe(8);
  });

  it("is not fooled by float representation error", () => {
    expect(decimalPlacesOf(10.99)).toBe(2);
    expect(decimalPlacesOf(0.07)).toBe(2);
    expect(decimalPlacesOf(1.005)).toBe(3);
  });

  it("treats null, undefined and empty input as no decimals", () => {
    expect(decimalPlacesOf(null)).toBe(0);
    expect(decimalPlacesOf(undefined)).toBe(0);
    expect(decimalPlacesOf("")).toBe(0);
  });

  it("expands exponent notation instead of waving it through", () => {
    expect(decimalPlacesOf(1e-7)).toBe(7);
    expect(decimalPlacesOf("1E5")).toBe(0);
    expect(decimalPlacesOf("1.2e3")).toBe(0);
    expect(decimalPlacesOf("1004.999e0")).toBe(3);
  });

  it("does not throw on non-numeric input", () => {
    expect(decimalPlacesOf("abc")).toBe(0);
    expect(decimalPlacesOf({})).toBe(0);
  });
});

describe("the NaN-accepting guards are gone", () => {
  const routes = readFileSync(join(import.meta.dirname, "..", "routes", "routes.ts"), "utf8");

  const codeOnly = (text: string) =>
    text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

  it("card funding validates with Number.isFinite before trusting the amount", () => {
    const handler = codeOnly(
      routes.slice(
        routes.indexOf('app.post("/api/cards/:cardId/fund"'),
        routes.indexOf('app.post("/api/cards/:cardId/withdraw"'),
      ),
    );
    expect(handler.length).toBeGreaterThan(500);

    expect(handler).not.toContain("if (!amountNgn || parseFloat(amountNgn) <= 0)");
    expect(handler).toContain("parseCustomerAmount(amountNgn)");

    expect(handler).not.toContain("parseFloat(amountNgn)");
  });

  it("internal transfers reject NaN and sub-kobo precision", () => {
    const handler = routes.slice(
      routes.indexOf('app.post("/api/transfers/internal"'),
      routes.indexOf('app.post("/api/transfers/internal"') + 4000,
    );
    expect(handler).toContain("parseCustomerAmount(amount)");
    expect(handler).toContain('"TOO_PRECISE"');
    expect(handler).toContain('"AMOUNT_PRECISION"');
    expect(handler).not.toContain("parseFloat(amount)");

    const validatedAt = handler.indexOf("parseCustomerAmount(amount)");
    const usedAt = handler.indexOf("parsed.toFixed(2)");
    expect(validatedAt).toBeGreaterThan(0);
    expect(usedAt).toBeGreaterThan(validatedAt);
  });
});

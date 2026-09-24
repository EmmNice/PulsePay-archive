import fs from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { swervAmountUnit, describeAmountUnit, toWireAmount } = await import(
  "../../adapters/swerv/amounts"
);

const CONFIG_RAW = fs.readFileSync(path.join(__dirname, "..", "PaymentConfig.ts"), "utf8");

const CONFIG_SRC = CONFIG_RAW.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");

const ORIGINAL = process.env.SWERV_AMOUNT_UNIT;
afterEach(() => {
  if (ORIGINAL === undefined) delete process.env.SWERV_AMOUNT_UNIT;
  else process.env.SWERV_AMOUNT_UNIT = ORIGINAL;
});

describe("the rule has exactly one implementation", () => {
  it("the config log calls swervAmountUnit rather than reading the env var", () => {
    expect(CONFIG_SRC).toMatch(/swervAmountUnit\(\)/);
    expect(CONFIG_SRC).toMatch(/amountUnit=\$\{swervUnit\}/);
  });

  it("the comment-stripper actually works, so the negative assertions mean something", () => {
    expect(CONFIG_SRC).toMatch(/export const paymentConfig/);
    expect(CONFIG_SRC.length).toBeLessThan(CONFIG_RAW.length);
    expect(CONFIG_RAW).toMatch(/SWERV_AMOUNT_UNIT === "minor"/);
    expect(CONFIG_SRC).not.toMatch(/SWERV_AMOUNT_UNIT === "minor"/);
  });

  it("the config no longer re-derives the unit from process.env", () => {
    expect(CONFIG_SRC).not.toMatch(/SWERV_AMOUNT_UNIT === "minor"/);
    expect(CONFIG_SRC).not.toMatch(/SWERV_AMOUNT_UNIT === "major"\s*\?\s*"major"/);
  });
});

describe("the default is minor, because Swerv confirmed it", () => {
  it("sends minor units when the variable is unset", () => {
    delete process.env.SWERV_AMOUNT_UNIT;
    expect(swervAmountUnit()).toBe("minor");
    expect(toWireAmount(12.34, "USD")).toBe(1234);
  });

  it("honours an explicit minor", () => {
    process.env.SWERV_AMOUNT_UNIT = "minor";
    expect(swervAmountUnit()).toBe("minor");
  });

  it("only an exact 'major' disables the conversion", () => {
    for (const typo of ["Major", "MAJOR", " major", "maior", "1", "true", ""]) {
      process.env.SWERV_AMOUNT_UNIT = typo;
      expect(swervAmountUnit(), `"${typo}" must not enable major`).toBe("minor");
    }
    process.env.SWERV_AMOUNT_UNIT = "major";
    expect(swervAmountUnit()).toBe("major");
    expect(toWireAmount(12.34, "USD")).toBe(12.34);
  });
});

describe("overriding to major is announced, not silent", () => {
  it("the config warns when the override is active", () => {
    expect(CONFIG_SRC).toMatch(/swervUnit === "major"/);
    expect(CONFIG_SRC).toMatch(/describeAmountUnit\(\)/);
  });

  it("the description names the override and the contradiction", () => {
    process.env.SWERV_AMOUNT_UNIT = "major";
    const text = describeAmountUnit();
    expect(text).toMatch(/overridden/i);
    expect(text).toMatch(/contrary to Swerv/i);
  });

  it("the description states the conversion in the default case", () => {
    delete process.env.SWERV_AMOUNT_UNIT;
    const text = describeAmountUnit();
    expect(text).toMatch(/minor/);
    expect(text).toMatch(/Swerv-confirmed/i);
  });
});

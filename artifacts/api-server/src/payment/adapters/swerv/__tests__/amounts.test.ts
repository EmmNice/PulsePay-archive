/**
 * Amount-unit conversion.
 *
 * These tests exist because Swerv's documentation contradicts itself about units
 * (Create Card says major units, Fund/Withdraw prose says smallest units). The
 * contradiction is quarantined in `amounts.ts`; these tests pin the behaviour of
 * both settings so that flipping `SWERV_AMOUNT_UNIT` once Swerv confirms the rule
 * is a one-line change with proof attached rather than a hopeful edit.
 */

import { describe, it, expect, afterEach, beforeEach } from "vitest";
import {
  describeAmountUnit,
  fromWireAmount,
  swervAmountUnit,
  toWireAmount,
} from "../amounts.js";

afterEach(() => {
  delete process.env.SWERV_AMOUNT_UNIT;
});

describe("unit selection", () => {
  it("defaults to major units", () => {
    expect(swervAmountUnit()).toBe("major");
  });

  it("switches to minor only on the exact string 'minor'", () => {
    process.env.SWERV_AMOUNT_UNIT = "minor";
    expect(swervAmountUnit()).toBe("minor");
  });

  it.each(["MINOR", "Minor", "kobo", "cents", "true", "1", ""])(
    "treats %o as major, so a typo cannot switch on a hundred-fold conversion",
    (value) => {
      process.env.SWERV_AMOUNT_UNIT = value;
      expect(swervAmountUnit()).toBe("major");
    },
  );

  it("reports the active assumption for the startup log", () => {
    expect(describeAmountUnit()).toContain("major");
    process.env.SWERV_AMOUNT_UNIT = "minor";
    expect(describeAmountUnit()).toContain("minor");
  });
});

describe("major mode (the default)", () => {
  it("passes amounts through unchanged in both directions", () => {
    expect(toWireAmount(10, "USD")).toBe(10);
    expect(toWireAmount(10.5, "USD")).toBe(10.5);
    expect(fromWireAmount(10, "USD")).toBe(10);
    expect(fromWireAmount(1000, "NGN")).toBe(1000);
  });
});

describe("minor mode", () => {
  beforeEach(() => {
    process.env.SWERV_AMOUNT_UNIT = "minor";
  });

  it("multiplies on the way out and divides on the way in", () => {
    expect(toWireAmount(10, "USD")).toBe(1000);
    expect(fromWireAmount(1000, "USD")).toBe(10);
  });

  it("rounds rather than truncates, so a cent is not lost to binary representation", () => {
    // 10.15 * 100 === 1014.9999999999998 in IEEE-754. Truncating gives 1014,
    // which silently under-funds by a cent on every such amount.
    expect(toWireAmount(10.15, "USD")).toBe(1015);
    expect(toWireAmount(0.07, "USD")).toBe(7);
    expect(toWireAmount(29.29, "USD")).toBe(2929);
  });

  it("round-trips to the same major amount", () => {
    for (const amount of [0.01, 0.07, 1, 10.15, 29.29, 1234.56]) {
      expect(fromWireAmount(toWireAmount(amount, "USD"), "USD")).toBe(amount);
    }
  });

  it("returns 2dp on read rather than carrying binary dust", () => {
    expect(fromWireAmount(1015, "USD")).toBe(10.15);
    expect(fromWireAmount(1, "USD")).toBe(0.01);
  });
});

describe("defensive behaviour", () => {
  it("treats a missing balance as zero, because a card mid-issuance has none", () => {
    expect(fromWireAmount(undefined, "USD")).toBe(0);
    expect(fromWireAmount(null, "USD")).toBe(0);
  });

  it("refuses a non-numeric amount rather than producing NaN", () => {
    // A NaN here would be written to a numeric ledger column.
    expect(() => fromWireAmount("100" as unknown as number, "USD")).toThrow(TypeError);
    expect(() => fromWireAmount(Number.NaN, "USD")).toThrow(TypeError);
    expect(() => fromWireAmount(Number.POSITIVE_INFINITY, "USD")).toThrow(TypeError);
    expect(() => toWireAmount(Number.NaN, "USD")).toThrow(TypeError);
  });

  it("names the function and the offending value in the error", () => {
    expect(() => toWireAmount(Number.NaN, "USD")).toThrow(/toWireAmount/);
  });

  it("falls back to 100 minor units for an unknown currency instead of failing", () => {
    process.env.SWERV_AMOUNT_UNIT = "minor";
    expect(toWireAmount(5, "GBP")).toBe(500);
    expect(fromWireAmount(500, "GBP")).toBe(5);
  });
});

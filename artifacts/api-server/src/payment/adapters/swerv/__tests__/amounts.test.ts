/**
 * Amount-unit conversion.
 *
 * Swerv confirmed (2026-08-31) that card amounts are in the **smallest currency unit**:
 * $10.00 is sent as `1000`. That is the default these tests pin.
 *
 * The `major` override is still tested because this is a hundred-fold conversion and the
 * ability to correct it without a deploy is worth keeping — but note the guard has
 * flipped direction: only an explicit `major` disables the conversion, so a typo cannot
 * silently turn it off and start sending amounts a hundred times too small.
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
  it("defaults to minor units, as Swerv confirmed", () => {
    expect(swervAmountUnit()).toBe("minor");
  });

  it("switches to major only on the exact string 'major'", () => {
    process.env.SWERV_AMOUNT_UNIT = "major";
    expect(swervAmountUnit()).toBe("major");
  });

  it.each(["MAJOR", "Major", "dollars", "naira", "true", "1", ""])(
    "treats %o as minor, so a typo cannot silently disable the conversion",
    (value) => {
      // The guard points the other way now: the dangerous mistake is turning the x100
      // conversion OFF and sending amounts a hundred times too small.
      process.env.SWERV_AMOUNT_UNIT = value;
      expect(swervAmountUnit()).toBe("minor");
    },
  );

  it("reports the active unit for the startup log, and flags an override", () => {
    expect(describeAmountUnit()).toContain("minor");
    process.env.SWERV_AMOUNT_UNIT = "major";
    expect(describeAmountUnit()).toContain("major");
    expect(describeAmountUnit()).toMatch(/overridden/i);
  });
});

describe("major mode (the explicit override)", () => {
  beforeEach(() => {
    process.env.SWERV_AMOUNT_UNIT = "major";
  });

  it("passes amounts through unchanged in both directions", () => {
    expect(toWireAmount(10, "USD")).toBe(10);
    expect(toWireAmount(10.5, "USD")).toBe(10.5);
    expect(fromWireAmount(10, "USD")).toBe(10);
    expect(fromWireAmount(1000, "NGN")).toBe(1000);
  });
});

describe("minor mode (the Swerv-confirmed default)", () => {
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
    expect(toWireAmount(5, "GBP")).toBe(500);
    expect(fromWireAmount(500, "GBP")).toBe(5);
  });
});

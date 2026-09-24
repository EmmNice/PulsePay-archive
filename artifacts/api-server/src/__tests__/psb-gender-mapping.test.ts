import { describe, it, expect } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { toPsbGender, normalizeGenderLabel } = await import("../psb-format.js");

describe("toPsbGender — the codes 9PSB confirmed", () => {
  it("maps male to 0", () => {
    expect(toPsbGender("male")).toBe(0);
    expect(toPsbGender("Male")).toBe(0);
    expect(toPsbGender("MALE")).toBe(0);
    expect(toPsbGender("m")).toBe(0);
    expect(toPsbGender("M")).toBe(0);
  });

  it("maps female to 1", () => {
    expect(toPsbGender("female")).toBe(1);
    expect(toPsbGender("Female")).toBe(1);
    expect(toPsbGender("f")).toBe(1);
    expect(toPsbGender("F")).toBe(1);
  });

  it("never maps male to 1 or female to 0 — the inversion that shipped once", () => {
    expect(toPsbGender("male")).not.toBe(1);
    expect(toPsbGender("female")).not.toBe(0);
  });

  it("never emits 2, which 9PSB do not define", () => {
    for (const input of ["male", "female", "m", "f", 0, 1, "0", "1"]) {
      expect([0, 1]).toContain(toPsbGender(input as any));
    }
  });

  it("passes an already-coded value through unchanged", () => {
    expect(toPsbGender(0)).toBe(0);
    expect(toPsbGender(1)).toBe(1);
    expect(toPsbGender("0")).toBe(0);
    expect(toPsbGender("1")).toBe(1);
  });

  it("returns a NUMBER, not a string", () => {
    expect(typeof toPsbGender("male")).toBe("number");
    expect(typeof toPsbGender("0")).toBe("number");
    expect(JSON.stringify({ gender: toPsbGender("male") })).toBe('{"gender":0}');
  });

  it("THROWS rather than guessing when the value is absent or unrecognised", () => {
    for (const input of [null, undefined, "", "  ", "other", "unknown", "male ish", 2, -1, 99]) {
      expect(() => toPsbGender(input as any), `should throw for ${JSON.stringify(input)}`).toThrow();
    }
  });

  it("does not treat a stray whitespace-padded label as unmappable", () => {
    expect(toPsbGender(" male ")).toBe(0);
    expect(toPsbGender("  FEMALE  ")).toBe(1);
  });
});

describe("normalizeGenderLabel — what gets STORED", () => {
  it("canonicalises every recognised spelling to one of two labels", () => {
    for (const input of ["male", "Male", "M", "m", 0, "0", " male "]) {
      expect(normalizeGenderLabel(input as any)).toBe("male");
    }
    for (const input of ["female", "Female", "F", "f", 1, "1", " FEMALE "]) {
      expect(normalizeGenderLabel(input as any)).toBe("female");
    }
  });

  it("returns null instead of throwing, because it runs while saving a PASSED verification", () => {
    for (const input of [null, undefined, "", "other", "unknown", 2]) {
      expect(normalizeGenderLabel(input as any)).toBeNull();
    }
  });

  it("round-trips through toPsbGender", () => {
    expect(toPsbGender(normalizeGenderLabel("M"))).toBe(0);
    expect(toPsbGender(normalizeGenderLabel("f"))).toBe(1);
    expect(toPsbGender(normalizeGenderLabel(0))).toBe(0);
    expect(toPsbGender(normalizeGenderLabel(1))).toBe(1);
  });
});

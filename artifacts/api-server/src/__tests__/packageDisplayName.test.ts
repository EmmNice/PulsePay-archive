import { describe, it, expect, vi } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
vi.mock("../db.js", () => ({ db: {}, pool: {} }));

const { packageDisplayName, slugifyPlanName } = await import("../billerCatalogue.js");

describe("the reported names", () => {
  it.each([
    ["DStv Yanga - N6,000", 6000, "DStv Yanga"],
    ["DStv Compact + Showmax – N20,750", 20750, "DStv Compact + Showmax"],
    ["DStv Confam + Great Wall + Showmax – N19,300", 19300, "DStv Confam + Great Wall + Showmax"],
    ["DStv Confam + Padi + Showmax – N19,900", 19900, "DStv Confam + Padi + Showmax"],
  ])("%s → %s", (label, amount, expected) => {
    expect(packageDisplayName(label, amount)).toBe(expected);
  });

  it("keeps a `+` that joins two real products", () => {
    expect(packageDisplayName("DStv Compact + Showmax – N20,750", 20750)).toContain("+");
  });
});

describe("separators and currency spellings", () => {
  it.each([
    ["DStv Padi N2,500", 2500],
    ["DStv Padi ₦2,500", 2500],
    ["DStv Padi NGN2,500", 2500],
    ["DStv Padi - N2500", 2500],
    ["DStv Padi – 2,500", 2500],
    ["DStv Padi — N2,500", 2500],
    ["DStv Padi | N2,500", 2500],
    ["DStv Padi: N2,500", 2500],
    ["DStv Padi, N2,500", 2500],
    ["DStv Padi  N2,500  ", 2500],
  ])("strips %s", (label, amount) => {
    expect(packageDisplayName(label, amount)).toBe("DStv Padi");
  });

  it("handles a decimal price", () => {
    expect(packageDisplayName("Prepaid Top-up - N1,500.00", 1500)).toBe("Prepaid Top-up");
  });
});

describe("the number is removed only when it IS the price", () => {
  it("keeps a trailing number that does not match the amount", () => {
    expect(packageDisplayName("StarTimes Nova 1", 1900)).toBe("StarTimes Nova 1");
    expect(packageDisplayName("GOtv Max 2", 4850)).toBe("GOtv Max 2");
    expect(packageDisplayName("DStv Premium W", 44500)).toBe("DStv Premium W");
  });

  it("keeps a price that disagrees with the amount", () => {
    expect(packageDisplayName("DStv Yanga - N6,000", 6500)).toBe("DStv Yanga - N6,000");
  });

  it("strips regardless of how the price is punctuated, as long as it parses to the amount", () => {
    expect(packageDisplayName("DStv Yanga - N6000", 6000)).toBe("DStv Yanga");
    expect(packageDisplayName("DStv Yanga - N6,000", 6000)).toBe("DStv Yanga");
  });
});

describe("nothing is ever mangled into uselessness", () => {
  it("returns a name consisting only of its price unchanged", () => {
    expect(packageDisplayName("N6,000", 6000)).toBe("N6,000");
    expect(packageDisplayName("6000", 6000)).toBe("6000");
  });

  it("passes through a name with no trailing figure", () => {
    expect(packageDisplayName("DStv Compact", 10500)).toBe("DStv Compact");
    expect(packageDisplayName("GOtv Smallie", 1900)).toBe("GOtv Smallie");
  });

  it("survives empty and whitespace input", () => {
    expect(packageDisplayName("", 100)).toBe("");
    expect(packageDisplayName("   ", 100)).toBe("");
  });

  it("survives a non-finite amount", () => {
    expect(packageDisplayName("DStv Yanga - N6,000", NaN)).toBe("DStv Yanga - N6,000");
  });
});

describe("the slug is unaffected", () => {
  it("still derives from the verbatim label, not the display name", () => {
    const label = "DStv Compact + Showmax – N20,750";
    expect(slugifyPlanName(label)).toBe("dstv-compact-showmax-n20-750");
    expect(slugifyPlanName(label)).not.toBe(slugifyPlanName(packageDisplayName(label, 20750)));
  });
});

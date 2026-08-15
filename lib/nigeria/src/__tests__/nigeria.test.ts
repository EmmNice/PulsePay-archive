import { describe, it, expect } from "vitest";
import {
  NIGERIA_STATES,
  NIGERIA_LGAS,
  NIGERIA_LGA_COUNT,
  isNigerianState,
  lgasForState,
  isLgaOfState,
  formatNigerianAddress,
} from "../index.js";

describe("the dataset is complete and correct", () => {
  it("has 36 states plus the FCT", () => {
    expect(NIGERIA_STATES).toHaveLength(37);
    expect(NIGERIA_STATES).toContain("FCT");
  });

  it("has exactly 774 LGAs — the official count", () => {
    expect(NIGERIA_LGA_COUNT).toBe(774);
  });

  it("matches the official per-state counts for the distinctive states", () => {
    // Spot checks that would catch a truncated or duplicated import.
    expect(NIGERIA_LGAS["Kano"]).toHaveLength(44);
    expect(NIGERIA_LGAS["Katsina"]).toHaveLength(34);
    expect(NIGERIA_LGAS["Oyo"]).toHaveLength(33);
    expect(NIGERIA_LGAS["Bayelsa"]).toHaveLength(8);
    expect(NIGERIA_LGAS["FCT"]).toHaveLength(6);
  });

  it("has no duplicate LGA within a state", () => {
    for (const [state, lgas] of Object.entries(NIGERIA_LGAS)) {
      expect(new Set(lgas).size, `${state} has a duplicate LGA`).toBe(lgas.length);
    }
  });

  it("carries no disambiguation suffix in any LGA name", () => {
    /*
     * The source dataset labelled repeated names "Surulere Oyo State" etc. That
     * suffix is not part of the LGA name, would not match a utility bill or a
     * provider record, and would look like a bug to a customer choosing it.
     */
    for (const [state, lgas] of Object.entries(NIGERIA_LGAS)) {
      for (const lga of lgas) {
        expect(lga, `${state} -> ${lga}`).not.toMatch(/ (Oyo|Lagos|Kwara) State$/);
      }
    }
  });

  it("keeps the names that genuinely repeat across states", () => {
    // Stripping the suffixes must not have collapsed real duplicates away.
    expect(NIGERIA_LGAS["Lagos"]).toContain("Surulere");
    expect(NIGERIA_LGAS["Oyo"]).toContain("Surulere");
    expect(NIGERIA_LGAS["Kwara"]).toContain("Ekiti");
    expect(NIGERIA_LGAS["Ekiti"]).toContain("Ado Ekiti");
  });

  it("sorts LGAs so a dropdown needs no sorting at render time", () => {
    for (const [state, lgas] of Object.entries(NIGERIA_LGAS)) {
      const sorted = [...lgas].sort((a, b) => a.localeCompare(b));
      expect(lgas, `${state} is not sorted`).toEqual(sorted);
    }
  });
});

describe("isNigerianState", () => {
  it("accepts real states and rejects everything else", () => {
    expect(isNigerianState("Lagos")).toBe(true);
    expect(isNigerianState("FCT")).toBe(true);
    expect(isNigerianState("Federal Capital Territory")).toBe(false); // keyed as FCT
    expect(isNigerianState("Lagos State")).toBe(false);
    expect(isNigerianState("lagos")).toBe(false);
    expect(isNigerianState("")).toBe(false);
    expect(isNigerianState(null)).toBe(false);
    expect(isNigerianState(undefined)).toBe(false);
    expect(isNigerianState(42)).toBe(false);
  });

  it("is not fooled by inherited object properties", () => {
    // A naive `NIGERIA_LGAS[value]` truthiness check would accept these.
    expect(isNigerianState("constructor")).toBe(false);
    expect(isNigerianState("toString")).toBe(false);
    expect(isNigerianState("__proto__")).toBe(false);
  });
});

describe("lgasForState", () => {
  it("returns the LGAs of a real state", () => {
    expect(lgasForState("Lagos")).toContain("Ikeja");
    expect(lgasForState("FCT")).toContain("Municipal Area Council");
  });

  it("returns empty for nothing-selected-yet rather than throwing", () => {
    // The dependent dropdown renders this before a state is chosen.
    expect(lgasForState(null)).toEqual([]);
    expect(lgasForState(undefined)).toEqual([]);
    expect(lgasForState("")).toEqual([]);
    expect(lgasForState("Atlantis")).toEqual([]);
  });
});

describe("isLgaOfState — the check the server needs", () => {
  it("accepts a matched pair", () => {
    expect(isLgaOfState("Lagos", "Ikeja")).toBe(true);
    expect(isLgaOfState("Kano", "Dala")).toBe(true);
  });

  it("rejects an LGA that exists but belongs to another state", () => {
    /*
     * The realistic bad payload: the customer picks Lagos, selects Ikeja, then
     * changes the state to Kano without the LGA being cleared. Validating the LGA
     * on its own would accept it.
     */
    expect(isLgaOfState("Kano", "Ikeja")).toBe(false);
    expect(isLgaOfState("Lagos", "Dala")).toBe(false);
  });

  it("still distinguishes the three names that repeat", () => {
    expect(isLgaOfState("Lagos", "Surulere")).toBe(true);
    expect(isLgaOfState("Oyo", "Surulere")).toBe(true);
    expect(isLgaOfState("Kano", "Surulere")).toBe(false);
  });

  it("rejects junk without throwing", () => {
    expect(isLgaOfState("Lagos", "")).toBe(false);
    expect(isLgaOfState("", "Ikeja")).toBe(false);
    expect(isLgaOfState(null, null)).toBe(false);
    expect(isLgaOfState("Lagos", 7)).toBe(false);
  });
});

describe("formatNigerianAddress", () => {
  it("composes the single line 9PSB expects", () => {
    expect(
      formatNigerianAddress({ street: "12 Marina Street", city: "Lagos Island", lga: "Lagos Island", state: "Lagos" }),
    ).toBe("12 Marina Street, Lagos Island, Lagos Island, Lagos");
  });

  it("omits missing parts instead of leaving empty commas", () => {
    expect(formatNigerianAddress({ street: "12 Marina Street", state: "Lagos" })).toBe("12 Marina Street, Lagos");
    expect(formatNigerianAddress({ street: "  ", state: "Lagos" })).toBe("Lagos");
    expect(formatNigerianAddress({})).toBe("");
  });
});

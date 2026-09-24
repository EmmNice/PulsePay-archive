import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  validateProfile,
  normaliseDateOfBirth,
  dateOfBirthBounds,
  isProfileComplete,
  MIN_AGE_YEARS,
} from "@workspace/onboarding-profile";

const SRC = readFileSync(
  join(__dirname, "..", "pages", "Onboarding.tsx"),
  "utf8",
);

describe("the inescapable screen has an escape", () => {
  it("offers sign-out", () => {
    expect(SRC).toContain("button-onboarding-signout");
    expect(SRC).toMatch(/logout\(\)/);
  });

  it("takes logout from the shared auth hook rather than hand-rolling it", () => {
    expect(SRC).toMatch(/const \{ user, logout, isLoggingOut \} = useAuth\(\)/);
  });
});

describe("the submit button always explains itself", () => {
  it("is disabled only while the request is in flight, never for validation", () => {
    expect(SRC).toContain("disabled={profileMutation.isPending}");
    expect(SRC).not.toMatch(/disabled=\{!profileReady/);
    expect(SRC).not.toMatch(/const profileReady/);
  });

  it("validates on press and renders a message per field", () => {
    expect(SRC).toContain("onClick={handleSubmit}");
    expect(SRC).toContain("validateProfile(");
    for (const field of ["dateOfBirth", "gender", "street", "state", "lga"]) {
      expect(SRC, `${field} needs a visible error`).toContain(`errors.${field}`);
    }
  });

  it("normalises a stored date of birth instead of feeding a poisoned value in", () => {
    expect(SRC).toContain("normaliseDateOfBirth(status.personal?.dateOfBirth)");
  });

  it("bounds the date picker so an under-18 date cannot be chosen", () => {
    expect(SRC).toContain("min={dobBounds.min}");
    expect(SRC).toContain("max={dobBounds.max}");
  });
});

describe("validateProfile reports every problem at once", () => {
  const empty = { dateOfBirth: "", gender: "", street: "", state: "", lga: "" };

  it("names all five rather than stopping at the first", () => {
    expect(Object.keys(validateProfile(empty)).sort()).toEqual(
      ["dateOfBirth", "gender", "lga", "state", "street"],
    );
  });

  it("explains the invisible street-length rule in words", () => {
    const errors = validateProfile({ ...empty, street: "No 5" });
    expect(errors.street).toMatch(/house number/i);
    expect(errors.street).not.toBe("Enter your street address.");
  });

  it("still reports a blank street as blank", () => {
    expect(validateProfile(empty).street).toBe("Enter your street address.");
  });

  it("accepts a complete form", () => {
    expect(
      isProfileComplete({
        dateOfBirth: "1990-05-05",
        gender: "male",
        street: "12 Adeola Odeku Street",
        state: "Lagos",
        lga: "Eti Osa",
      }),
    ).toBe(true);
  });

  it("rejects an under-18 date with a reason the customer can act on", () => {
    const asOf = new Date("2026-08-18T00:00:00Z");
    const errors = validateProfile(
      { dateOfBirth: "2020-01-01", gender: "male", street: "12 Adeola Odeku", state: "Lagos", lga: "Eti Osa" },
      asOf,
    );
    expect(errors.dateOfBirth).toContain(String(MIN_AGE_YEARS));
  });
});

describe("normaliseDateOfBirth keeps the form usable", () => {
  it("passes an ISO date through", () => {
    expect(normaliseDateOfBirth("1997-05-05")).toBe("1997-05-05");
  });

  it("recovers the shape 9PSB's NIN lookup returns", () => {
    expect(normaliseDateOfBirth("09-04-1989")).toBe("1989-04-09");
    expect(normaliseDateOfBirth("09/04/1989")).toBe("1989-04-09");
  });

  it("recovers a JSON-serialised timestamp", () => {
    expect(normaliseDateOfBirth("1990-05-05T00:00:00.000Z")).toBe("1990-05-05");
  });

  it("returns empty for anything unusable, rather than a value that fails silently", () => {
    expect(normaliseDateOfBirth("not a date")).toBe("");
    expect(normaliseDateOfBirth(null)).toBe("");
    expect(normaliseDateOfBirth(undefined)).toBe("");
  });
});

describe("dateOfBirthBounds", () => {
  it("puts the latest allowed birthday exactly 18 years back", () => {
    const { min, max } = dateOfBirthBounds(new Date("2026-08-18T00:00:00Z"));
    expect(max).toBe("2008-08-18");
    expect(min).toBe("1906-08-18");
  });

  it("produces a max that the validator itself accepts", () => {
    const asOf = new Date("2026-08-18T00:00:00Z");
    const { min, max } = dateOfBirthBounds(asOf);
    expect(validateProfile({ dateOfBirth: max, gender: "m", street: "12 Main St", state: "Lagos", lga: "Eti Osa" }, asOf).dateOfBirth).toBeUndefined();
    expect(validateProfile({ dateOfBirth: min, gender: "m", street: "12 Main St", state: "Lagos", lga: "Eti Osa" }, asOf).dateOfBirth).toBeUndefined();
  });
});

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

/**
 * The onboarding profile screen — the one screen a customer cannot leave.
 *
 * ## The defect
 *
 * `ProtectedRoute` in CustomerApp redirects every customer whose
 * `onboardingStep !== "COMPLETE"` to `/onboarding`, and every other authenticated
 * route bounces them straight back. That makes this the harshest gate in the product:
 * a customer who cannot satisfy the form on it cannot use PulsePay at all.
 *
 * It shipped with:
 *
 *   1. **no way out** — no sign-out, no back, no navigation of any kind, and
 *   2. **no validation messages** — a single `profileReady` boolean disabled the only
 *      button on the page, with nothing anywhere saying which field was wrong. One of
 *      its rules, a five-character minimum on the street address, is invisible: "No 5"
 *      produced a dead button and silence.
 *
 * Together those are indistinguishable from a broken app, and they lock the customer
 * out of the product with no self-service recovery — not even signing out to try
 * another account. Reported from production as "I can't log out, I've just been stuck
 * here".
 *
 * A third, quieter dead end: `users.date_of_birth` is free text and 9PSB return dates
 * in more than one shape ("1997-05-05" from BVN, "09-04-1989" from NIN, per
 * psb-waas.ts). A non-ISO value made `<input type="date">` render EMPTY while the
 * submit predicate tested that same value against an ISO regex and failed — a blank
 * field and a dead button, with the customer unable to tell that anything was wrong.
 */

const SRC = readFileSync(
  join(__dirname, "..", "pages", "Onboarding.tsx"),
  "utf8",
);

describe("the inescapable screen has an escape", () => {
  it("offers sign-out", () => {
    // The specific complaint. If this ever regresses, a customer who cannot finish
    // the form is trapped in the product.
    expect(SRC).toContain("button-onboarding-signout");
    expect(SRC).toMatch(/logout\(\)/);
  });

  it("takes logout from the shared auth hook rather than hand-rolling it", () => {
    expect(SRC).toMatch(/const \{ user, logout, isLoggingOut \} = useAuth\(\)/);
  });
});

describe("the submit button always explains itself", () => {
  it("is disabled only while the request is in flight, never for validation", () => {
    // The regression that mattered: `disabled={!profileReady || ...}` gave no reason.
    expect(SRC).toContain("disabled={profileMutation.isPending}");
    expect(SRC).not.toMatch(/disabled=\{!profileReady/);
    expect(SRC).not.toMatch(/const profileReady/);
  });

  it("validates on press and renders a message per field", () => {
    expect(SRC).toContain("onClick={handleSubmit}");
    expect(SRC).toContain("validateProfile(");
    // Every required field must be able to show its own error.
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
    // Otherwise the customer discovers fields one submit at a time.
    expect(Object.keys(validateProfile(empty)).sort()).toEqual(
      ["dateOfBirth", "gender", "lga", "state", "street"],
    );
  });

  it("explains the invisible street-length rule in words", () => {
    const errors = validateProfile({ ...empty, street: "No 5" });
    expect(errors.street).toMatch(/house number/i);
    // Not the old "Enter your street address.", which reads as "you left it blank".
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
    // "09-04-1989" is dd-MM-yyyy, documented in psb-waas.ts.
    expect(normaliseDateOfBirth("09-04-1989")).toBe("1989-04-09");
    expect(normaliseDateOfBirth("09/04/1989")).toBe("1989-04-09");
  });

  it("recovers a JSON-serialised timestamp", () => {
    expect(normaliseDateOfBirth("1990-05-05T00:00:00.000Z")).toBe("1990-05-05");
  });

  it("returns empty for anything unusable, rather than a value that fails silently", () => {
    // An empty field the customer can fill beats a populated one they cannot see.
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
    // The picker's boundary and the validator's boundary must agree, or the one
    // selectable edge case is rejected on submit.
    const asOf = new Date("2026-08-18T00:00:00Z");
    const { min, max } = dateOfBirthBounds(asOf);
    expect(validateProfile({ dateOfBirth: max, gender: "m", street: "12 Main St", state: "Lagos", lga: "Eti Osa" }, asOf).dateOfBirth).toBeUndefined();
    expect(validateProfile({ dateOfBirth: min, gender: "m", street: "12 Main St", state: "Lagos", lga: "Eti Osa" }, asOf).dateOfBirth).toBeUndefined();
  });
});

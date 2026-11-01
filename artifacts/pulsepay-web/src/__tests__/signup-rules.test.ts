import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  fieldForServerError,
  normaliseSignupPhone,
  passwordChecks,
} from "../features/onboarding/signupRules";

const SIGNUP = readFileSync(join(__dirname, "..", "pages", "Signup.tsx"), "utf8");
const LOGIN = readFileSync(join(__dirname, "..", "pages", "Login.tsx"), "utf8");

describe("web sign-up follows the server's rules", () => {
  it("accepts Nigerian mobile numbers in the usual shapes and rejects the rest", () => {
    expect(normaliseSignupPhone("+234 801 234 5678")).toBe("08012345678");
    expect(normaliseSignupPhone("8012345678")).toBe("08012345678");
    expect(normaliseSignupPhone("0801")).toBeNull();
    expect(normaliseSignupPhone("06012345678")).toBeNull();
  });

  it("the password needs a letter and a number, as the server does", () => {
    expect(passwordChecks("abcdefgh").map((c) => c.met)).toEqual([true, true, false]);
    expect(passwordChecks("abcdefg1").every((c) => c.met)).toBe(true);
    expect(SIGNUP).toContain('.regex(/[a-zA-Z]/, "Include at least one letter.")');
    expect(SIGNUP).toContain('.regex(/[0-9]/, "Include at least one number.")');
  });

  it("puts a server refusal next to its field", () => {
    expect(fieldForServerError("PHONE_INVALID", 400, "x")).toMatchObject({ field: "phone" });
    expect(fieldForServerError(undefined, 409, "An account with this email already exists")).toMatchObject({
      field: "email",
      emailTaken: true,
    });
    expect(fieldForServerError(undefined, 500, "boom")).toBeNull();
  });

  it("shows a live checklist and gives browsers the right autofill hints", () => {
    expect(SIGNUP).toContain('data-testid="password-checklist"');
    expect(SIGNUP).toContain('autoComplete="given-name"');
    expect(SIGNUP).toContain('autoComplete="family-name"');
    expect(SIGNUP).toContain('mode: "onTouched"');
  });

  it("sends the phone in the shape the server stores, and has no dead error branch", () => {
    expect(SIGNUP).toContain("phone: normaliseSignupPhone(rest.phone) ?? rest.phone");
    expect(SIGNUP).not.toContain("if (!res.ok)");
  });
});

describe("web sign-in", () => {
  it("uses one name for a failed sign-in and lets the browser fill codes and accounts", () => {
    expect(LOGIN).not.toContain('"Login failed"');
    expect(LOGIN).toContain('autoComplete="one-time-code"');
    expect(LOGIN).toContain('autoComplete="username"');
  });
});

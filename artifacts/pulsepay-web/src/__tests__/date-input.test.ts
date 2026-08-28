/**
 * The web half of the typed-date contract.
 *
 * The mask itself is tested exhaustively in the mobile suite
 * (`pulsepay-mobile/lib/__tests__/dateInput.test.ts`) against the same
 * `@workspace/date-input` module, so this file does not repeat the calendar
 * algebra. What it covers is the part that is web-specific and was the actual
 * defect here: the three fields that used to be `type="date"`.
 *
 * `type="date"` is what made the web app disagree with the app. Its display order
 * follows the BROWSER's locale, so the same field showed `mm/dd/yyyy` to a customer
 * on en-US Chrome and `dd/mm/yyyy` to one on en-GB, while the app asked for
 * something else again. Asserting on the source text is how this suite checks
 * screens elsewhere, and it is enough to prove the picker is gone and the shared
 * component is in its place.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DATE_INPUT_MAX_LENGTH,
  DATE_INPUT_PLACEHOLDER,
  DATE_OF_BIRTH_RULE,
  formatDateInput,
  parseDateInput,
  toDateInputDisplay,
} from "@workspace/date-input";

const WEB_SRC = join(import.meta.dirname, "..");

const read = (...parts: string[]) => readFileSync(join(WEB_SRC, ...parts), "utf8");

/**
 * The same trick `no-vendor-names-in-ui.test.ts` uses: assertions about what a file
 * DOES must not be satisfied or broken by what its comments SAY. `DateInput.tsx`
 * explains at length why it is not a `type="date"` picker, and a naive
 * `not.toContain('type="date"')` would fail on that explanation.
 */
const code = (...parts: string[]) =>
  read(...parts)
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");

describe("the shared mask is reachable from the web app", () => {
  /*
   * A smoke test, not a duplicate of the mobile suite: if the workspace link or the
   * package `exports` field were wrong, this is what would fail, and it would fail
   * before a build does.
   */
  it("asks for the year first", () => {
    expect(DATE_INPUT_PLACEHOLDER).toBe("YYYY/MM/DD");
    expect(DATE_INPUT_MAX_LENGTH).toBe(10);
  });

  it("formats and parses through the same code the app uses", () => {
    expect(formatDateInput("20200115")).toBe("2020/01/15");
    expect(parseDateInput("2020/01/15", {})).toEqual({ ok: true, iso: "2020-01-15" });
    expect(toDateInputDisplay("1990-06-02")).toBe("1990/06/02");
  });

  it("still enforces the 18+ rule the BVN step depends on", () => {
    const now = new Date(2026, 7, 18);
    expect(parseDateInput("1990/01/15", DATE_OF_BIRTH_RULE, now).ok).toBe(true);
    expect(parseDateInput("2015/01/01", DATE_OF_BIRTH_RULE, now).ok).toBe(false);
  });
});

describe("DateInput component", () => {
  const component = code("components", "DateInput.tsx");

  it("is a text field with a numeric keypad, not a native picker", () => {
    expect(component).toContain('type="text"');
    expect(component).toContain('inputMode="numeric"');
    expect(component).not.toContain('type="date"');
  });

  it("takes its placeholder and length from the shared module rather than repeating them", () => {
    expect(component).toContain("DATE_INPUT_PLACEHOLDER");
    expect(component).toContain("DATE_INPUT_MAX_LENGTH");
    expect(component).not.toMatch(/placeholder="[YMD/-]+"/);
  });

  it("reports ISO to the parent, and empty while the value is incomplete", () => {
    // The draft must never hold a partial date: `validateTier2Step` would accept a
    // two-digit year and the provider would reject the bundle after five steps.
    expect(component).toContain('onChange(parsed.ok ? parsed.iso : "")');
  });
});

describe("no KYC date field uses the native picker any more", () => {
  it.each([
    ["features/kyc", "Tier2Wizard.tsx"],
    ["pages", "KYC.tsx"],
  ] as const)("%s/%s", (dir, file) => {
    const source = code(dir, file);
    expect(source).not.toContain('type="date"');
    expect(source).toContain("DateInput");
  });

  it("passes each field the rule that matches it", () => {
    const wizard = code("features", "kyc", "Tier2Wizard.tsx");
    // An issue date cannot be in the future; an expiry date cannot be in the past.
    // Swapping these would reject every valid document, so the pairing is asserted.
    expect(wizard).toMatch(/input-id-issue-date/);
    expect(wizard).toMatch(/rule=\{ID_ISSUE_DATE_RULE\}/);
    expect(wizard).toMatch(/rule=\{ID_EXPIRY_DATE_RULE\}/);

    const kyc = code("pages", "KYC.tsx");
    expect(kyc).toMatch(/rule=\{DATE_OF_BIRTH_RULE\}/);
  });

  it("keeps the test ids the existing tests and tooling target", () => {
    const wizard = code("features", "kyc", "Tier2Wizard.tsx");
    expect(wizard).toContain('data-testid="input-id-issue-date"');
    expect(wizard).toContain('data-testid="input-id-expiry-date"');
    expect(read("pages", "KYC.tsx")).toContain('data-testid="input-dob"');
  });
});

describe("the ISO contract with the API is unchanged", () => {
  it("still sends dateOfBirth straight through, because the field yields ISO", () => {
    // This is why swapping the control was safe: the parent state kept its shape.
    expect(read("pages", "KYC.tsx")).toContain("dateOfBirth: dob");
  });

  it("still stores ISO in the Tier 2 draft the shared validator checks", () => {
    const wizard = code("features", "kyc", "Tier2Wizard.tsx");
    expect(wizard).toContain('set("idIssueDate", iso)');
    expect(wizard).toContain('set("idExpiryDate", iso)');
  });
});

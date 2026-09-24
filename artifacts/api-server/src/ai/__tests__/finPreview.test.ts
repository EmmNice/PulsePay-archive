import { describe, it, expect } from "vitest";
import { vi } from "vitest";

vi.mock("../../db.js", () => ({ db: { execute: async () => ({ rows: [] }) }, pool: {} }));

const { previewOf } = await import("../finConversation.js");

describe("markdown is not shown to the customer as syntax", () => {
  it("removes bold markers and keeps the figure", () => {
    expect(previewOf("Your current balance is **₦500.00**.")).toBe(
      "Your current balance is ₦500.00.",
    );
  });

  it("removes bold markers from a label inside a row", () => {
    expect(previewOf("- **Electricity:** ₦2,000.00")).toBe("· Electricity: ₦2,000.00");
  });

  it("turns a multi-line breakdown into one readable line", () => {
    const reply = [
      "Your top spending categories:",
      "- **Electricity:** ₦2,000.00",
      "- **Airtime:** ₦285.00",
    ].join("\n");
    expect(previewOf(reply)).toBe(
      "Your top spending categories: · Electricity: ₦2,000.00 · Airtime: ₦285.00",
    );
  });

  it("removes single-asterisk emphasis", () => {
    expect(previewOf("That was *not* a duplicate charge.")).toBe(
      "That was not a duplicate charge.",
    );
  });

  it("leaves a bare asterisk alone", () => {
    expect(previewOf("The rate is 2 * 1.5%.")).toBe("The rate is 2 * 1.5%.");
  });

  it("does not mistake a multiplication for emphasis across a sentence", () => {
    expect(previewOf("5 * 4 and 3 * 2")).toBe("5 * 4 and 3 * 2");
  });

  it("collapses newlines and runs of whitespace", () => {
    expect(previewOf("Line one\n\n  Line   two\t\tend")).toBe("Line one Line two end");
  });

  it("trims to a length that fits a two-line preview", () => {
    const long = `${"word ".repeat(60)}end`;
    const preview = previewOf(long);
    expect(preview.length).toBeLessThanOrEqual(110);
    expect(preview).not.toContain("end");
  });

  it("keeps the naira sign and the digits intact", () => {
    expect(previewOf("**₦1,250,000.00** was debited.")).toContain("₦1,250,000.00");
  });

  it("survives a reply that is nothing but markers", () => {
    expect(typeof previewOf("****")).toBe("string");
    expect(previewOf("- ")).toBe("·");
  });

  it("returns an empty string for whitespace", () => {
    expect(previewOf("   \n\t ")).toBe("");
  });
});

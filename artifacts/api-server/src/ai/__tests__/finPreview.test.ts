/**
 * The one-line summary shown in the conversation history list.
 *
 * Fin's replies carry the small amount of markdown its formatting rules permit — bold
 * for figures, hyphens for the rows of a breakdown — and the chat renderer turns those
 * into styled text and aligned amount tables. The history sheet has no renderer, and
 * was showing the syntax raw: a screenshot of the list read
 * "Your current balance is **₦500.00**." with the asterisks on screen.
 *
 * Stripped on the server rather than in the client because the preview is a server
 * field and every consumer of it wants the same plain line.
 */
import { describe, it, expect } from "vitest";
import { vi } from "vitest";

// The module opens a connection pool at import time; nothing here touches the database.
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
    // A separator between rows, so "₦2,000.00" and "Airtime" do not run together.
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
    // A lone `*` is not emphasis, and eating it would corrupt the sentence.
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
    // Truncating a figure is worse than omitting it, so the cut must not land inside
    // one when the reply opens with the number that matters.
    expect(previewOf("**₦1,250,000.00** was debited.")).toContain("₦1,250,000.00");
  });

  it("survives a reply that is nothing but markers", () => {
    // Degenerate input. What matters is that it returns a string rather than throwing
    // or looping — a preview is decoration, and no reply should be unlistable.
    expect(typeof previewOf("****")).toBe("string");
    expect(previewOf("- ")).toBe("·");
  });

  it("returns an empty string for whitespace", () => {
    expect(previewOf("   \n\t ")).toBe("");
  });
});

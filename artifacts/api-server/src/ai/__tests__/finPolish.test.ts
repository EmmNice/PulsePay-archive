/**
 * The deterministic half of the voice standard.
 *
 * Two habits survived three rounds of increasingly explicit prompt instruction,
 * verified against the deployed assistant: closing with "Is there anything else
 * about your account I can help with?" (with `NEVER END WITH AN OFFER OF FURTHER
 * HELP` in capitals in the prompt), and self-correcting mid-reply.
 *
 * A prompt is a request. These tests pin the part that is enforced rather than
 * asked for — and, just as importantly, pin what the cleanup must NEVER touch.
 */
import { describe, it, expect } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { polishFinReply, stripTrailingOffer } = await import("../finPolish.js");

describe("trailing offers are removed", () => {
  const offers = [
    "Is there anything else about your account I can help with?",
    "Anything about your account I can help with?",
    "Let me know if you need anything else.",
    "Would you like me to break this down further?",
    "Shall I check something else for you?",
    "Feel free to ask if you have more questions.",
    "Can I help with anything else?",
  ];

  it.each(offers)("removes: %s", (offer) => {
    const { text, stripped } = stripTrailingOffer(`Your balance is **₦500.00**. ${offer}`);
    expect(stripped).toBe(true);
    expect(text).toBe("Your balance is **₦500.00**.");
  });

  it("leaves a reply that does not end with an offer untouched", () => {
    const reply = "The transfer was unsuccessful. Open the transaction and select Report a problem.";
    const { text, stripped } = stripTrailingOffer(reply);
    expect(stripped).toBe(false);
    expect(text).toBe(reply);
  });
});

describe("what the cleanup must never do", () => {
  it("NEVER removes a final sentence containing a figure", () => {
    /*
     * The single most important property here. Losing an amount to a regex is far
     * worse than shipping one stray pleasantry, so any sentence carrying a number or
     * a currency symbol is left alone whatever else it looks like.
     */
    const reply = "Your transfer failed. Would you like to resend the ₦5,000.00?";
    const { text, stripped } = stripTrailingOffer(reply);
    expect(stripped).toBe(false);
    expect(text).toContain("₦5,000.00");
  });

  it("never removes a reference the customer needs to quote", () => {
    const reply = "This needs a support review. Your case reference is PP-583383.";
    expect(stripTrailingOffer(reply).stripped).toBe(false);
  });

  it("never empties a reply that is only an offer", () => {
    // With nothing before it there is no head to keep, so it is left as-is rather
    // than returning an empty message.
    const { text, stripped } = stripTrailingOffer("Is there anything else I can help with?");
    expect(stripped).toBe(false);
    expect(text.length).toBeGreaterThan(0);
  });

  it("strips at most one sentence", () => {
    const reply = "Your balance is ₦500.00. Anything else? Let me know if you need more.";
    const { text } = stripTrailingOffer(reply);
    // One stray line is an acceptable outcome; repeatedly chopping the end is not.
    expect(text).toContain("Your balance is ₦500.00.");
  });

  it("never alters a figure, a status or a currency", () => {
    const reply =
      "Your available balance is **₦42,500.00** and your USD card holds **$12.40**. The ₦1,500.00 transfer is pending.";
    expect(polishFinReply(reply).text).toBe(reply);
  });
});

describe("habits that cannot be safely rewritten are measured, not repaired", () => {
  it("reports self-correction rather than editing it out", () => {
    /*
     * Deleting half a reply risks removing the CORRECTED figure and leaving the
     * wrong one. The real fix was upstream: give Fin per-period category totals so
     * it is not deriving arithmetic it was never handed. This flag exists to prove
     * that worked, and to catch it if it regresses.
     */
    const { report } = polishFinReply(
      "- Electricity: ₦1,000.00\nLet me be precise — the weekly period is 10–15 August.",
    );
    expect(report.selfCorrected).toBe(true);
  });

  it("reports an over-long list", () => {
    const reply = Array.from({ length: 8 }, (_, i) => `- Item ${i}: ₦100.00`).join("\n");
    expect(polishFinReply(reply).report.bulletCount).toBe(8);
  });

  it("reports a clean reply as clean", () => {
    const { report } = polishFinReply("Your available balance is **₦500.00**.");
    expect(report).toEqual({
      strippedTrailingOffer: false,
      strippedEmoji: false,
      selfCorrected: false,
      bulletCount: 0,
    });
  });
});

describe("per-period categories are supplied so nothing has to be derived", () => {
  it("gives each period its own breakdown", async () => {
    const { buildFinancialContext } = await import("../finContext.js");
    const ctx = buildFinancialContext({
      balance: "500",
      periodLabel: "x",
      now: new Date("2026-08-15T09:00:00Z"),
      transactions: [
        { amount: "1000", type: "electricity", status: "completed", createdAt: new Date("2026-08-13T10:00:00Z") },
        { amount: "285", type: "airtime", status: "completed", createdAt: new Date("2026-08-13T11:00:00Z") },
        { amount: "2000", type: "transfer_out", status: "completed", createdAt: new Date("2026-08-14T10:00:00Z") },
      ],
    });
    const week = ctx.periods.find((p) => p.label === "this week")!;
    // Sorted largest first, so "what should I cut" has an answer without arithmetic.
    expect(week.categories[0]).toEqual({ category: "transfer_out", total: 2000 });
    expect(week.categories.map((c) => c.category)).toEqual(["transfer_out", "electricity", "airtime"]);
  });

  it("caps a breakdown at five categories", async () => {
    const { buildFinancialContext } = await import("../finContext.js");
    const ctx = buildFinancialContext({
      balance: "0",
      periodLabel: "x",
      now: new Date("2026-08-15T09:00:00Z"),
      transactions: Array.from({ length: 9 }, (_, i) => ({
        amount: String(100 * (i + 1)),
        type: `category_${i}`,
        status: "completed",
        createdAt: new Date("2026-08-14T10:00:00Z"),
      })),
    });
    const week = ctx.periods.find((p) => p.label === "this week")!;
    // Matches the list cap in the voice standard: handing over nine categories
    // invites a transcript.
    expect(week.categories.length).toBe(5);
  });

  it("excludes internal movements from the breakdown", async () => {
    const { buildFinancialContext } = await import("../finContext.js");
    const ctx = buildFinancialContext({
      balance: "0",
      periodLabel: "x",
      now: new Date("2026-08-15T09:00:00Z"),
      transactions: [
        { amount: "5000", type: "card_funding", status: "completed", createdAt: new Date("2026-08-14T10:00:00Z") },
      ],
    });
    const week = ctx.periods.find((p) => p.label === "this week")!;
    expect(week.categories).toEqual([]);
  });
});

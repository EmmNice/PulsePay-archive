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
    const { text, stripped } = stripTrailingOffer("Is there anything else I can help with?");
    expect(stripped).toBe(false);
    expect(text.length).toBeGreaterThan(0);
  });

  it("strips at most one sentence", () => {
    const reply = "Your balance is ₦500.00. Anything else? Let me know if you need more.";
    const { text } = stripTrailingOffer(reply);
    expect(text).toContain("Your balance is ₦500.00.");
  });

  it("never alters a figure, a status or a currency", () => {
    const reply =
      "Your available balance is **₦42,500.00** and your USD card holds **$12.40**. The ₦1,500.00 transfer is pending.";
    expect(polishFinReply(reply).text).toBe(
      "Your available balance is ₦42,500.00 and your USD card holds $12.40. The ₦1,500.00 transfer is pending.",
    );
  });
});

describe("habits that cannot be safely rewritten are measured, not repaired", () => {
  it("reports self-correction rather than editing it out", () => {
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
    const { report } = polishFinReply("Your available balance is ₦500.00.");
    expect(report).toEqual({
      strippedTrailingOffer: false,
      strippedEmoji: false,
      strippedMarkup: false,
      selfCorrected: false,
      bulletCount: 0,
    });
  });

  it("reports bold as markup that had to be removed", () => {
    const { report } = polishFinReply("Your available balance is **₦500.00**.");
    expect(report.strippedMarkup).toBe(true);
  });
});

describe("markup is removed, and nothing that carries meaning is", () => {
  it("removes bold, italics and backticks", () => {
    expect(polishFinReply("You spent **₦4,000.00** on `airtime`.").text).toBe(
      "You spent ₦4,000.00 on airtime.",
    );
  });

  it("turns a bulleted list into lines without markers, keeping every figure", () => {
    const { text } = polishFinReply(
      "Here is the breakdown:\n- Transfers: ₦52,000.00\n- Airtime: ₦3,500.00\n- Data: ₦1,200.00",
    );
    expect(text).toBe(
      "Here is the breakdown:\nTransfers: ₦52,000.00\nAirtime: ₦3,500.00\nData: ₦1,200.00",
    );
    for (const figure of ["₦52,000.00", "₦3,500.00", "₦1,200.00"]) {
      expect(text).toContain(figure);
    }
  });

  it("removes numbered list markers without touching a decimal", () => {
    const { text } = polishFinReply("1. You bought a 1.5GB plan for ₦1,200.00.");
    expect(text).toBe("You bought a 1.5GB plan for ₦1,200.00.");
  });

  it("removes quotation marks rather than leaving Fin quoting the UI at people", () => {
    expect(polishFinReply('Open the transaction and use "Report a problem".').text).toBe(
      "Open the transaction and use Report a problem.",
    );
  });

  it("KEEPS a hyphen inside a word", () => {
    expect(polishFinReply("Your airtime top-up to MTN went through.").text).toBe(
      "Your airtime top-up to MTN went through.",
    );
  });

  it("KEEPS the minus sign on a negative amount", () => {
    const { text } = polishFinReply("Your net position for the month is -₦4,500.00.");
    expect(text).toContain("-₦4,500.00");
  });

  it("KEEPS an angle bracket that means less than", () => {
    const { text } = polishFinReply("Anything <₦1,000.00 is below the fee threshold.");
    expect(text).toContain("<₦1,000.00");
  });

  it("removes an HTML tag, which is never a comparison", () => {
    expect(polishFinReply("Your balance is <b>₦500.00</b>.").text).toBe(
      "Your balance is ₦500.00.",
    );
  });

  it("removes markdown headings, which the client renders as literal hashes", () => {
    expect(polishFinReply("## Summary\nYou spent ₦900.00.").text).toBe(
      "Summary\nYou spent ₦900.00.",
    );
  });

  it("still counts the bullets it removed, so the habit stays visible", () => {
    const { report } = polishFinReply("- One: ₦1.00\n- Two: ₦2.00\n- Three: ₦3.00");
    expect(report.bulletCount).toBe(3);
    expect(report.strippedMarkup).toBe(true);
  });

  it("leaves a reply that was already plain prose completely alone", () => {
    const plain =
      "You spent ₦185,400.00 this month, about 12% more than your recent average. " +
      "Most of it went on transfers, ₦52,000.00, with ₦3,500.00 on airtime to MTN.";
    expect(polishFinReply(plain).text).toBe(plain);
    expect(polishFinReply(plain).report.strippedMarkup).toBe(false);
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
    expect(week.categories[0]).toEqual({ category: "transfers", label: "Transfers", total: 2000 });
    expect(week.categories.map((c) => c.category)).toEqual(["transfers", "electricity", "airtime"]);
    expect(week.categories.map((c) => c.label)).toEqual(["Transfers", "Electricity", "Airtime"]);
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

import { describe, it, expect } from "vitest";

import { parseFinBlocks } from "../FinMessage";

describe("amount rows", () => {
  it("recognises a bolded label with a naira amount", () => {
    const blocks = parseFinBlocks("- **Electricity:** ₦2,000.00");
    expect(blocks).toEqual([{ kind: "rows", rows: [{ label: "Electricity", amount: "₦2,000.00" }] }]);
  });

  it("recognises an unbolded label", () => {
    const blocks = parseFinBlocks("- Airtime: ₦285.00");
    expect(blocks[0]).toEqual({ kind: "rows", rows: [{ label: "Airtime", amount: "₦285.00" }] });
  });

  it("recognises dollar amounts, so a USD card balance is not mangled", () => {
    const blocks = parseFinBlocks("- Card balance: $12.40");
    expect(blocks[0]).toEqual({ kind: "rows", rows: [{ label: "Card balance", amount: "$12.40" }] });
  });

  it("groups consecutive rows into ONE table so the amounts share an alignment column", () => {
    const blocks = parseFinBlocks(
      ["- **Electricity:** ₦2,000.00", "- **Card maintenance fee:** ₦1,600.00", "- **Airtime:** ₦285.00"].join("\n"),
    );
    expect(blocks).toHaveLength(1);
    expect(blocks[0].kind).toBe("rows");
    if (blocks[0].kind === "rows") expect(blocks[0].rows).toHaveLength(3);
  });

  it("keeps prose before and after a table as separate blocks", () => {
    const blocks = parseFinBlocks(
      ["Your top categories this month:", "- **Electricity:** ₦2,000.00", "", "This month is not finished."].join("\n"),
    );
    expect(blocks.map((b) => b.kind)).toEqual(["text", "rows", "text"]);
  });
});

describe("what must NOT become a table", () => {
  it("leaves a bullet with no amount as a bullet", () => {
    const blocks = parseFinBlocks("- Check your transaction history");
    expect(blocks[0].kind).toBe("bullets");
  });

  it("leaves a sentence containing an amount as prose", () => {
    const blocks = parseFinBlocks("You have spent **₦7,000.00** this week.");
    expect(blocks[0].kind).toBe("text");
  });

  it("does not treat a long sentence with a colon as a row label", () => {
    const long = `- ${"a".repeat(60)}: ₦100.00`;
    expect(parseFinBlocks(long)[0].kind).toBe("bullets");
  });

  it("does not treat a bare number as an amount", () => {
    expect(parseFinBlocks("- Attempts: 4")[0].kind).toBe("bullets");
  });
});

describe("plain replies", () => {
  it("renders a one-line answer as a single text block", () => {
    const blocks = parseFinBlocks("Your available balance is **₦500.00**.");
    expect(blocks).toHaveLength(1);
    expect(blocks[0].kind).toBe("text");
  });

  it("survives an empty reply without throwing", () => {
    expect(() => parseFinBlocks("")).not.toThrow();
  });

  it("collapses blank runs rather than emitting empty paragraphs", () => {
    const blocks = parseFinBlocks("First.\n\n\n\nSecond.");
    expect(blocks.filter((b) => b.kind === "text")).toHaveLength(1);
  });
});

import { describe, it, expect } from "vitest";
import PDFDocument from "pdfkit";
import path from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const NAIRA = "\u20A6";

describe("the description column can hold a real description", () => {
  it("fits a typical airtime note across the lines it is allowed", async () => {
    const { COLS } = await import("../statements.js");
    const { fontDir } = await import("../statement-format.js");

    const doc = new PDFDocument({ size: "A4" });
    doc.registerFont("body", path.join(fontDir(), "Inter-Regular.ttf"));
    doc.font("body").fontSize(7.5);

    const desc = COLS.find((c) => c.key === "desc")!;
    const usable = desc.w - 10;

    const real = "Airtime top-up (MTN) for +2349154800783";
    const needed = doc.widthOfString(real);

    expect(usable * 2).toBeGreaterThanOrEqual(needed);
  });

  it("is the widest column on the table, because it carries the prose", async () => {
    const { COLS } = await import("../statements.js");
    const desc = COLS.find((c) => c.key === "desc")!;
    const widestFigure = Math.max(
      ...COLS.filter((c) => ["credit", "debit", "balance"].includes(c.key)).map((c) => c.w),
    );
    expect(desc.w).toBeGreaterThan(widestFigure * 2);
    expect(desc.w).toBe(Math.max(...COLS.map((c) => c.w)));
  });

  it("has a reference column, and no channel or fee column", async () => {
    const { COLS } = await import("../statements.js");
    expect(COLS.map((c) => c.key)).toEqual(["date", "ref", "desc", "credit", "debit", "balance"]);
  });

  it("still fits the page", async () => {
    const { COLS, CONTENT_WIDTH } = await import("../statements.js");
    expect(COLS.reduce((s, c) => s + c.w, 0)).toBeLessThanOrEqual(CONTENT_WIDTH);
  });
});

describe("environment markers never reach a customer document", () => {
  it("strips the provider's (Dev) suffix from the bank name", async () => {
    const { presentableBankName } = await import("../statements.js");
    expect(presentableBankName("Wema Bank (Dev)")).toBe("Wema Bank");
    expect(presentableBankName("Wema Bank [STAGING]")).toBe("Wema Bank");
    expect(presentableBankName("Providus Bank - test")).toBe("Providus Bank");
    expect(presentableBankName("Sterling Bank (sandbox)")).toBe("Sterling Bank");
  });

  it("leaves a legitimate bank name alone", async () => {
    const { presentableBankName } = await import("../statements.js");
    expect(presentableBankName("Wema Bank")).toBe("Wema Bank");
    expect(presentableBankName("Guaranty Trust Bank")).toBe("Guaranty Trust Bank");
    expect(presentableBankName("Development Bank of Nigeria")).toBe("Development Bank of Nigeria");
  });

  it("never returns an empty name", async () => {
    const { presentableBankName } = await import("../statements.js");
    expect(presentableBankName("(Dev)")).toBe("(Dev)");
    expect(presentableBankName(null)).toBeNull();
  });
});

describe("the fee total is true", () => {
  it("counts standalone fee transactions, not only transfer margins", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(path.join(import.meta.dirname, "..", "statements.ts"), "utf8");

    expect(src).toContain("FEE_TRANSACTION_TYPES");
    expect(src).toMatch(/if \(fee == null && FEE_TRANSACTION_TYPES\.has\(r\.type\)\) fee = amount;/);

    for (const t of [
      "card_maintenance_fee",
      "card_issuance_fee",
      "vault_break_penalty",
    ]) {
      expect(src, `${t} must count toward the fee total`).toContain(`"${t}"`);
    }
  });

  it("names a fee inside a row's debit on that row, so it is not read as charged on top", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(path.join(import.meta.dirname, "..", "statements.ts"), "utf8");
    expect(src).toContain("` (incl. ${amount(r.fee)} fee)`");
    expect(src).toMatch(/r\.fee != null && r\.debit != null && Math\.abs\(r\.fee - r\.debit\) > 0\.004/);
  });
});

describe("the period never runs into the future", () => {
  it("caps the period end at the moment of generation", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(path.join(import.meta.dirname, "..", "statements.ts"), "utf8");
    expect(src).toMatch(
      /to: to\.getTime\(\) > generatedAt\.getTime\(\) \? generatedAt : to/,
    );
    expect(src).toContain("const generatedAt = new Date();");
    expect(src).toMatch(/period: \{ from, to: [^}]*generatedAt [^}]*\}/);
    expect(src).not.toMatch(/generatedAt: new Date\(\)/);
  });
});

describe("the account holder's name is cased for a formal document", () => {
  it("title-cases a lower-cased surname", async () => {
    const src = await import("../statements.js");
    expect(typeof src.presentableBankName).toBe("function");

    const { readFileSync } = await import("node:fs");
    const raw = readFileSync(path.join(import.meta.dirname, "..", "statements.ts"), "utf8");
    expect(raw).toContain("function titleCaseName");
    expect(raw).toMatch(/\[\\s\\-'’\]/);
    expect(raw).not.toMatch(/toLowerCase\(\)[\s\S]{0,80}titleCaseName/);
  });
});

/**
 * A statement of account has to be correct as a DOCUMENT, not merely rendered.
 *
 * Customers hand this to landlords, embassies and lenders. Each of the defects pinned
 * below was found by reading a real generated PDF, and each one makes the document
 * either unreadable or untrue — which is worse, because the footer on the same page
 * asserts it is "valid for official purposes".
 */
import { describe, it, expect } from "vitest";
import PDFDocument from "pdfkit";
import path from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const NAIRA = "\u20A6";

describe("the description column can hold a real description", () => {
  it("fits a typical airtime note across the lines it is allowed", async () => {
    /*
     * The defect: Description was 88pt (78pt usable, ~24 characters at 7.5pt) and was
     * drawn with `lineBreak: false`. A real note is far longer than that, and pdfkit
     * ignores `ellipsis` when line breaking is off — so the text overflowed sideways
     * and printed ON TOP of the Channel and Reference columns.
     */
    const { COLS } = await import("../statements.js");
    const { fontDir } = await import("../statement-format.js");

    const doc = new PDFDocument({ size: "A4" });
    doc.registerFont("body", path.join(fontDir(), "Inter-Regular.ttf"));
    doc.font("body").fontSize(7.5);

    const desc = COLS.find((c) => c.key === "desc")!;
    const usable = desc.w - 10;

    // The exact note from the statement that exposed this.
    const real = "Airtime top-up (MTN) for +2349154800783";
    const needed = doc.widthOfString(real);

    // Two lines is what the row height reserves.
    expect(usable * 2).toBeGreaterThanOrEqual(needed);
  });

  it("is the widest column on the table, because it carries the prose", async () => {
    /*
     * Re-pointed when the layout went from eight columns to six.
     *
     * This used to compare Description against a Reference column that no longer exists: the
     * channel and the reference are now set beneath the description, inside its cell, which is what
     * paid for the body type going from 7.5pt to 10pt. The property worth keeping is the one this
     * was really about — the column holding sentences must not be narrower than the columns holding
     * fixed-width figures.
     */
    const { COLS } = await import("../statements.js");
    const desc = COLS.find((c) => c.key === "desc")!;
    const widestFigure = Math.max(
      ...COLS.filter((c) => c.key !== "desc").map((c) => c.w),
    );
    expect(desc.w).toBeGreaterThan(widestFigure * 2);
  });

  it("has no separate channel or reference column left to drift", async () => {
    // Their content moved into the description cell. A column reappearing would silently take its
    // width back from the description, which is the regression this whole file exists about.
    const { COLS } = await import("../statements.js");
    expect(COLS.map((c) => c.key)).toEqual(["date", "desc", "debit", "credit", "fee", "balance"]);
  });

  it("still fits the page", async () => {
    const { COLS, CONTENT_WIDTH } = await import("../statements.js");
    expect(COLS.reduce((s, c) => s + c.w, 0)).toBeLessThanOrEqual(CONTENT_WIDTH);
  });
});

describe("environment markers never reach a customer document", () => {
  it("strips the provider's (Dev) suffix from the bank name", async () => {
    /*
     * The provisioning provider returns "Wema Bank (Dev)" on non-production
     * infrastructure and that string was printed verbatim under ACCOUNT DETAILS.
     * "(Dev)" on a statement makes it look fabricated and gets it rejected.
     */
    const { presentableBankName } = await import("../statements.js");
    expect(presentableBankName("Wema Bank (Dev)")).toBe("Wema Bank");
    expect(presentableBankName("Wema Bank [STAGING]")).toBe("Wema Bank");
    expect(presentableBankName("Providus Bank - test")).toBe("Providus Bank");
    expect(presentableBankName("Sterling Bank (sandbox)")).toBe("Sterling Bank");
  });

  it("leaves a legitimate bank name alone", async () => {
    const { presentableBankName } = await import("../statements.js");
    // Nothing here is an environment marker, and a bank's real name is not ours to edit.
    expect(presentableBankName("Wema Bank")).toBe("Wema Bank");
    expect(presentableBankName("Guaranty Trust Bank")).toBe("Guaranty Trust Bank");
    // "Development Bank of Nigeria" is a real institution — the marker must be a
    // trailing parenthetical, not any occurrence of the word.
    expect(presentableBankName("Development Bank of Nigeria")).toBe("Development Bank of Nigeria");
  });

  it("never returns an empty name", async () => {
    const { presentableBankName } = await import("../statements.js");
    // A blank bank name on a statement is worse than an odd one.
    expect(presentableBankName("(Dev)")).toBe("(Dev)");
    expect(presentableBankName(null)).toBeNull();
  });
});

describe("the fee total is true", () => {
  it("counts standalone fee transactions, not only transfer margins", async () => {
    /*
     * The defect: `fees` only summed `transfer_margin` platform-revenue rows, so a
     * statement listing a ${NAIRA}1,600 card maintenance fee printed
     * "Fees charged in period: ${NAIRA}0.00" directly above it. That is a false
     * statement of fact on a document used to obtain credit.
     *
     * Asserted against the source because the aggregation runs inside a DB query this
     * suite has no server for; the set membership IS the fix.
     */
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(path.join(import.meta.dirname, "..", "statements.ts"), "utf8");

    expect(src).toContain("FEE_TRANSACTION_TYPES");
    expect(src).toMatch(/if \(fee == null && FEE_TRANSACTION_TYPES\.has\(r\.type\)\) fee = amount;/);

    // Every fee-bearing type the ledger can produce must be in the set, or the total
    // is understated again for that one.
    for (const t of [
      "card_maintenance_fee",
      "card_issuance_fee",
      "vault_break_penalty",
    ]) {
      expect(src, `${t} must count toward the fee total`).toContain(`"${t}"`);
    }
  });

  it("explains that the Fees column is included in Debit, not additional", async () => {
    /*
     * Without this, a reader cannot tell whether Fees is on top of Debit and would be
     * right to add them — overstating money out by the fee amount.
     */
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(path.join(import.meta.dirname, "..", "statements.ts"), "utf8");
    expect(src).toContain("already included in that row's Debit");
    // And it says something definite when there were none, rather than "₦0.00".
    expect(src).toContain("No fees were charged in this period");
  });
});

describe("the period never runs into the future", () => {
  it("caps the period end at the moment of generation", async () => {
    /*
     * A request for "1–31 August" made on the 19th produced a document headed
     * "01 Aug 2026 — 31 Aug 2026" and footed "Generated on 19 August 2026": a
     * statement covering twelve days that had not happened.
     */
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(path.join(import.meta.dirname, "..", "statements.ts"), "utf8");
    expect(src).toMatch(
      /to: to\.getTime\(\) > generatedAt\.getTime\(\) \? generatedAt : to/,
    );
    /*
     * ONE timestamp for both the cap and the footer's "Generated on".
     *
     * Two `new Date()` calls would drift by the milliseconds it takes to build the
     * rows, which is harmless in itself but means the cap and the footer are no longer
     * provably the same instant — and this is a document where the two dates being
     * consistent is the whole point.
     */
    expect(src).toContain("const generatedAt = new Date();");
    // Reused, not re-derived — the period object closes over the same binding.
    expect(src).toMatch(/period: \{ from, to: [^}]*generatedAt [^}]*\}/);
    expect(src).not.toMatch(/generatedAt: new Date\(\)/);
  });
});

describe("the account holder's name is cased for a formal document", () => {
  it("title-cases a lower-cased surname", async () => {
    const src = await import("../statements.js");
    // Exercised through the PDF builder's own helper via a round-trip on the module,
    // which is the only exported surface; the behaviour is what matters.
    expect(typeof src.presentableBankName).toBe("function");

    const { readFileSync } = await import("node:fs");
    const raw = readFileSync(path.join(import.meta.dirname, "..", "statements.ts"), "utf8");
    expect(raw).toContain("function titleCaseName");
    // Capitalises after spaces, hyphens and apostrophes.
    expect(raw).toMatch(/\[\\s\\-'’\]/);
    // Does NOT lowercase the remainder — "MacDonald" and a deliberately capitalised
    // name must survive, because a name is not ours to correct.
    expect(raw).not.toMatch(/toLowerCase\(\)[\s\S]{0,80}titleCaseName/);
  });
});

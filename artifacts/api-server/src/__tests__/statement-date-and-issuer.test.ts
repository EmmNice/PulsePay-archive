/**
 * Two defects visible on a real statement that no assertion in this suite could see.
 *
 * Both were found by the owner photographing a generated PDF, which is worth recording:
 * `statement-premium-design.test.ts` checks colours, alignment, the column-width SUM and
 * the exact footer wording, and all 32 of those passed while every single row on the
 * document printed a mangled date and the ACCOUNT DETAILS block named a third party.
 *
 * ── 1. THE DATE CELL WAS BREAKING IN THE WRONG PLACE ─────────────────────────────
 *
 * `rowDateTime` returns "15 Aug 26, 17:57" and the date column gave it a 50pt box, on
 * the stated intention that the time would fall to a second line under the date. It did
 * not. pdfkit measures a candidate word together with the space in front of it when it
 * decides where to break, so the line it could fit was "15 Aug" and not "15 Aug 26,":
 *
 *     "15 Aug 26, 17:57"   76.09pt   the whole string
 *     "15 Aug 26,"         49.41pt   fits 50 — but not with the following space
 *     "15 Aug 26, "        51.95pt   which is what pdfkit actually measured
 *     "01 Sept 26,"        52.49pt   over the box outright
 *
 * So the year was orphaned onto the second line with the time, and every row on a
 * six-page document read
 *
 *     15 Aug          01 Sept
 *     26, 17:57       26, 13:22
 *
 * A date that has to be reassembled by eye is not a small thing on a document that gets
 * handed to an embassy. The cell is now drawn as two explicit lines and does not depend
 * on the wrap point at all, and the column is wide enough for the widest month.
 *
 * ── 2. THE ACCOUNT BLOCK NAMED THE PARTNER BANK ──────────────────────────────────
 *
 * ACCOUNT DETAILS printed `["Bank", data.account.bankName]`, which in production is the
 * provisioning provider's own name — "9PSB" on 14 of the 16 live virtual accounts. That
 * is a third-party name on the customer's own statement, which is the thing this
 * codebase has been repeatedly instructed not to do, and `presentableBankName` had
 * already been written to tidy the SAME string for the SAME document without anybody
 * noticing that the string should not have been there.
 *
 * The row is now "Account provider — PulsePay NG". Deliberately not "Bank": PulsePay is
 * not a licensed bank and a statement must not imply otherwise. The account number is
 * what identifies the account, and the issuing entity is named with its RC number in
 * both the masthead and the footer.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import PDFDocument from "pdfkit";

/*
 * `statements.ts` reaches `db.ts` at import time, which refuses to load without a
 * connection string. Nothing here touches the database — the column table is a
 * constant and the rest is measurement — so a placeholder is enough, and it is the
 * same one the other statement suites use.
 */
process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { COLS, CONTENT_WIDTH } = await import("../statements.js");
const { fontDir, rowDateParts, rowDateTime } = await import("../statement-format.js");

const SRC = fs
  .readFileSync(path.resolve(__dirname, "..", "statements.ts"), "utf8")
  /*
   * Comments stripped. The docblocks in `statements.ts` quote the old broken
   * behaviour while explaining it — including the literal string "26, 17:57" — so a
   * scan that keeps them finds the defect in its own post-mortem.
   */
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/^\s*\/\/.*$/gm, "");

/** Measures with the real vendored font, through the real renderer's own API. */
function measurer() {
  const doc = new PDFDocument({ size: "A4" });
  doc.registerFont("M", path.join(fontDir(), "Inter-Regular.ttf"));
  doc.font("M");
  return (text: string, size: number) => doc.fontSize(size).widthOfString(text);
}

const BODY_PT = 10;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sept", "Oct", "Nov", "Dec"];

describe("the date cell is two lines, and both of them fit", () => {
  const width = measurer();
  const dateCol = COLS[0]!;
  /** pdfkit is given `width: c.w - 10`, the cell less its 5pt padding either side. */
  const box = dateCol.w - 10;

  it("splits the timestamp into a date and a time rather than one wrappable string", () => {
    expect(rowDateParts(new Date("2026-08-15T16:57:00Z"))).toEqual({
      date: "15 Aug 26",
      time: "17:57",
    });
  });

  it("still composes the single-line form from the same parts", () => {
    // `rowDateTime` is one expression over `rowDateParts` now, so the two cannot drift.
    expect(rowDateTime(new Date("2026-08-15T16:57:00Z"))).toBe("15 Aug 26, 17:57");
  });

  it("renders a missing date as a dash with no orphan time", () => {
    expect(rowDateParts(null)).toEqual({ date: "—", time: "" });
    expect(rowDateTime(null)).toBe("—");
  });

  it("fits the widest date of any month on one line", () => {
    /*
     * Checked for all twelve, because "Sept" is the only four-letter abbreviation
     * `en-NG` produces and it is therefore the only month that would have been
     * caught by a spot check in, say, February.
     */
    for (const month of MONTHS) {
      const widest = `30 ${month} 26`;
      expect(
        width(widest, BODY_PT),
        `"${widest}" needs ${width(widest, BODY_PT).toFixed(2)}pt but the date column ` +
          `gives it ${box}pt. It will wrap and orphan the year, which is the reported defect.`,
      ).toBeLessThan(box);
    }
  });

  it("fits the widest time on the second line", () => {
    expect(width("23:59", BODY_PT)).toBeLessThan(box);
  });

  it("keeps a real margin, not a rounding error", () => {
    /*
     * "30 May 26" measures 50.53pt and the old box was 50.00. A column sized to the
     * last tenth of a point is one font revision away from the same bug, so the
     * widest month has to leave several points spare.
     */
    const widest = Math.max(...MONTHS.map((m) => width(`30 ${m} 26`, BODY_PT)));
    expect(box - widest).toBeGreaterThan(3);
  });

  it("draws the two lines itself instead of relying on where pdfkit breaks", () => {
    // `lineBreak: false` on both, which is what makes the layout independent of the
    // measurement quirk that caused this.
    expect(SRC).toMatch(/rowDateParts\(r\.date\)/);
    expect(SRC).toMatch(/dateCell\.date[\s\S]{0,160}lineBreak:\s*false/);
    expect(SRC).toMatch(/dateCell\.time[\s\S]{0,200}lineBreak:\s*false/);
    // The old call, which handed a comma-joined string to the wrapper.
    expect(SRC).not.toMatch(/put\(rowDateTime\(/);
  });
});

describe("the table still fits the page after widening the date column", () => {
  it("sums to no more than the content width", () => {
    const sum = COLS.reduce((a, c) => a + c.w, 0);
    expect(sum).toBeLessThanOrEqual(CONTENT_WIDTH);
    // And is not so far under that a column was silently lost.
    expect(CONTENT_WIDTH - sum).toBeLessThan(2);
  });

  it("paid for the extra date width out of the description, not out of a money column", () => {
    /*
     * The money columns are sized for `9,999,999.99` in the bold face — the widest
     * amount a wallet can hold. Taking width from those clips a figure, which is not
     * a cosmetic problem on a statement. Description is the only column with slack.
     */
    const byKey = Object.fromEntries(COLS.map((c) => [c.key, c.w]));
    expect(byKey.debit).toBe(75);
    expect(byKey.credit).toBe(75);
    expect(byKey.fee).toBe(52);
    expect(byKey.balance).toBe(75);
    expect(byKey.date).toBeGreaterThanOrEqual(66);
  });

  it("leaves the description more than twice the width of any money column", () => {
    const byKey = Object.fromEntries(COLS.map((c) => [c.key, c.w]));
    expect(byKey.desc!).toBeGreaterThan(byKey.balance! * 2);
  });

  it("still holds a full short reference on the provenance line", () => {
    /*
     * The provenance line is `channel · REFERENCE` at 7.5pt under the description.
     * The reference is eight hex characters and clipping it is what makes a row
     * unquotable to support, so the narrowed description still has to hold the
     * longest realistic pairing.
     */
    const width = measurer();
    const descBox = COLS[1]!.w - 10;
    expect(width("Standing Order  ·  9C50970A", 7.5)).toBeLessThan(descBox);
    expect(width("NIP Transfer  ·  28866244266", 7.5)).toBeLessThan(descBox);
  });
});

describe("no third party is named on the customer's statement", () => {
  it("does not print the provisioning provider's bank name", () => {
    /*
     * "9PSB" on 14 of 16 live virtual accounts, printed verbatim under ACCOUNT
     * DETAILS as the value of a row labelled "Bank".
     */
    expect(SRC).not.toMatch(/\["Bank",/);
    expect(SRC).not.toMatch(/account\.bankName\s*\?\?/);
    // The field may still be ASSEMBLED — support needs the stored value — but it may
    // not reach the page.
    const render = SRC.slice(SRC.indexOf("export function renderStatementPdf"));
    expect(render).not.toContain("bankName");
  });

  it("names PulsePay as the account provider instead", () => {
    expect(SRC).toMatch(/\["Account provider", ISSUER\.fullName\]/);
  });

  it('does not call PulsePay a "bank", which it is not licensed as', () => {
    /*
     * The opposite failure, and the reason the label changed rather than the value:
     * swapping "9PSB" for "PulsePay" under a row headed "Bank" would trade a
     * third-party name for a false claim about a banking licence, on the one document
     * whose footer asserts it is "valid for official purposes".
     */
    const accountBlock = SRC.slice(
      SRC.indexOf("const accountLines"),
      SRC.indexOf("const labelW"),
    );
    expect(accountBlock).not.toMatch(/"Bank"/);
    expect(accountBlock).toContain("Account provider");
  });

  it("keeps the account number, which is what actually identifies the account", () => {
    expect(SRC).toMatch(/\["Account number", data\.account\.accountNumber/);
  });
});

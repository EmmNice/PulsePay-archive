import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import PDFDocument from "pdfkit";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { COLS, CONTENT_WIDTH } = await import("../statements.js");
const { fontDir, rowDateParts, rowDateTime } = await import("../statement-format.js");

const SRC = fs
  .readFileSync(path.resolve(__dirname, "..", "statements.ts"), "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/^\s*\/\/.*$/gm, "");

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
  const box = dateCol.w - 10;

  it("splits the timestamp into a date and a time rather than one wrappable string", () => {
    expect(rowDateParts(new Date("2026-08-15T16:57:00Z"))).toEqual({
      date: "15 Aug 2026",
      time: "17:57",
    });
  });

  it("still composes the single-line form from the same parts", () => {
    expect(rowDateTime(new Date("2026-08-15T16:57:00Z"))).toBe("15 Aug 2026, 17:57");
  });

  it("renders a missing date as a dash with no orphan time", () => {
    expect(rowDateParts(null)).toEqual({ date: "—", time: "" });
    expect(rowDateTime(null)).toBe("—");
  });

  it("fits the widest date of any month on one line", () => {
    for (const month of MONTHS) {
      const widest = `30 ${month} 2026`;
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
    const widest = Math.max(...MONTHS.map((m) => width(`30 ${m} 2026`, BODY_PT)));
    expect(box - widest).toBeGreaterThan(3);
  });

  it("draws the two lines itself instead of relying on where pdfkit breaks", () => {
    expect(SRC).toMatch(/rowDateParts\(r\.date\)/);
    expect(SRC).toMatch(/dateCell\.date[\s\S]{0,160}lineBreak:\s*false/);
    expect(SRC).toMatch(/dateCell\.time[\s\S]{0,200}lineBreak:\s*false/);
    expect(SRC).not.toMatch(/put\(rowDateTime\(/);
  });
});

describe("the table still fits the page after widening the date column", () => {
  it("sums to no more than the content width", () => {
    const sum = COLS.reduce((a, c) => a + c.w, 0);
    expect(sum).toBeLessThanOrEqual(CONTENT_WIDTH);
    expect(CONTENT_WIDTH - sum).toBeLessThan(2);
  });

  it("paid for the extra date width out of the description, not out of a money column", () => {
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
    const width = measurer();
    const descBox = COLS[1]!.w - 10;
    expect(width("Standing Order  ·  9C50970A", 7.5)).toBeLessThan(descBox);
    expect(width("NIP Transfer  ·  28866244266", 7.5)).toBeLessThan(descBox);
  });
});

describe("no third party is named on the customer's statement", () => {
  it("does not print the provisioning provider's bank name", () => {
    expect(SRC).not.toMatch(/\["Bank",/);
    expect(SRC).not.toMatch(/account\.bankName\s*\?\?/);
    const render = SRC.slice(SRC.indexOf("export function renderStatementPdf"));
    expect(render).not.toContain("bankName");
  });

  it("names PulsePay as the account provider instead", () => {
    expect(SRC).toMatch(/\["Account provider", ISSUER\.fullName\]/);
  });

  it('does not call PulsePay a "bank", which it is not licensed as', () => {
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

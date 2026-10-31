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

  it("prints row dates in the bank form, in Lagos time", async () => {
    const { statementDate, printedDate } = await import("../statement-format.js");
    expect(statementDate(new Date("2026-09-01T10:00:00Z"))).toBe("01-Sep-2026");
    // 23:30 UTC on 30 Sep is already 1 Oct in Lagos.
    expect(statementDate(new Date("2026-09-30T23:30:00Z"))).toBe("01-Oct-2026");
    expect(statementDate(null)).toBe("—");
    expect(printedDate(new Date("2026-10-02T09:00:00Z"))).toBe("02 - Oct - 2026");
  });

  it("fits every month's date in the date column, broken after the month", () => {
    const box = dateCol.w - 16;
    for (const month of MONTHS.map((m) => m.slice(0, 3))) {
      expect(width(`30-${month}-`, 8)).toBeLessThan(box);
    }
    expect(width("2026", 8)).toBeLessThan(box);
  });
});

describe("the table fits the page", () => {
  it("sums to no more than the content width", () => {
    const sum = COLS.reduce((a, c) => a + c.w, 0);
    expect(sum).toBeLessThanOrEqual(CONTENT_WIDTH);
    expect(CONTENT_WIDTH - sum).toBeLessThan(2);
  });

  it("leaves the description the widest column, because it carries the prose", () => {
    const byKey = Object.fromEntries(COLS.map((c) => [c.key, c.w]));
    expect(byKey.desc!).toBeGreaterThan(byKey.balance! * 2);
    expect(byKey.desc!).toBeGreaterThan(byKey.ref!);
  });

  it("holds a typical PP reference on one line at body size", () => {
    const box = COLS.find((c) => c.key === "ref")!.w - 12;
    expect(measurer()("PPQCK3QRKZT95Q", 8)).toBeLessThan(box);
  });
});

describe("no third party is named on the customer's statement", () => {
  it("does not print the provisioning provider's bank name", () => {
    expect(SRC).not.toMatch(/\["Bank",/);
    expect(SRC).not.toMatch(/account\.bankName\s*\?\?/);
    const render = SRC.slice(SRC.indexOf("export function renderStatementPdf"));
    expect(render).not.toContain("bankName");
  });

  it("names PulsePay as the issuer on every page", () => {
    expect(SRC).toContain("${ISSUER.fullName} · ${ISSUER.rcNumber} · ${ISSUER.headOffice}");
  });

  it('does not call PulsePay a "bank", which it is not licensed as', () => {
    const facts = SRC.slice(SRC.indexOf("const columns:"), SRC.indexOf("const factsTop"));
    expect(facts).not.toMatch(/"Bank"/);
  });

  it("keeps the account number, which is what actually identifies the account", () => {
    expect(SRC).toContain('data.account.accountNumber ?? "Not provisioned"');
  });
});

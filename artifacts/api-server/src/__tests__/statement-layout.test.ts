import { Writable } from "node:stream";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, it, expect, beforeAll } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { renderStatementPdf, COLS, CONTENT_WIDTH } = await import("../statements.js");
const { displayReferenceFromUuid } = await import("../transactions/displayReference.js");
const format = await import("../statement-format.js");

type StatementData = Parameters<typeof renderStatementPdf>[0];

const SRC = readFileSync(join(__dirname, "..", "statements.ts"), "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/(^|[^:])\/\/.*$/gm, "$1");

async function render(data: StatementData): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const sink = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.from(chunk));
      cb();
    },
  });
  const done = new Promise<void>((res, rej) => {
    sink.on("finish", () => res());
    sink.on("error", rej);
  });
  renderStatementPdf(data, sink);
  await done;
  return Buffer.concat(chunks);
}

function statement(rowCount: number, over: Partial<StatementData> = {}): StatementData {
  const rows = Array.from({ length: rowCount }, (_, i) => ({
    date: new Date(2026, 8, 1 + (i % 28), 14, 32),
    description: "Transfer to Chinaza Blessing Okeke — Guaranty Trust Bank",
    reference: "3f2b9c1a-7d4e-4f6a-9b2c-1e5d7a9c3b1f",
    providerReference: "PP-XFER-1234",
    debit: 1600,
    credit: null,
    fee: 26.88,
    balance: 48_900,
    status: "Successful",
    channel: "NIP Transfer",
  }));
  return {
    customer: {
      name: "Godson Chukwuemeka",
      email: "customer@example.com",
      phone: "08154800783",
      address: "14 Adeniyi Jones Avenue, Ikeja, Lagos",
    },
    account: {
      accountNumber: "1100090640",
      bankName: "9 Payment Service Bank",
      accountType: "Individual",
      currency: "NGN",
    },
    period: { from: new Date(2026, 8, 1), to: new Date(2026, 8, 30), generatedAt: new Date() },
    openingBalance: 250_000,
    closingBalance: 198_400,
    totals: { credits: 0, debits: 1600 * rowCount, fees: 26.88 * rowCount, count: rowCount },
    rows,
    balancesUnavailable: false,
    truncated: false,
    verificationReference: "PPS-2609-4K7QX2",
    qrPng: Buffer.from(
      "89504e470d0a1a0a0000000d4948445200000001000000010806000000" +
        "1f15c4890000000a49444154789c6300010000050001" +
        "0d0a2db40000000049454e44ae426082",
      "hex",
    ),
    ...over,
  } as StatementData;
}


const pageCount = (pdf: Buffer) => (pdf.toString("latin1").match(/\/Type\s*\/Page[^s]/g) ?? []).length;
const RENDER = SRC.slice(SRC.indexOf("export function renderStatementPdf"), SRC.indexOf("export async function issueStatement"));
const PAGE_PASS = RENDER.slice(RENDER.indexOf("const range = doc.bufferedPageRange();"));

describe("the engine is vector, and stays that way", () => {
  it("embeds a TrueType subset rather than rasterising type", async () => {
    expect((await render(statement(4))).toString("latin1")).toContain("/FontFile2");
  });

  it("draws the brand mark as paths, not as a placed image", () => {
    expect(SRC).toContain("for (const d of BRAND_MARK_PATHS) doc.path(d).fill(fill)");
    expect(SRC).toContain("M32 5.5 L48.5 22");
  });

  it("places no image but the verification QR: no logo bitmap, and no signature", () => {
    const images = RENDER.match(/doc\.image\(/g) ?? [];
    expect(images.length).toBe(1);
    expect(RENDER).toContain("doc.image(data.qrPng,");
  });

  it("has no canvas or headless-browser step anywhere in the pipeline", () => {
    for (const forbidden of ["puppeteer", "playwright", "node-canvas", "createCanvas", "toDataURL"]) {
      expect(SRC, `the renderer reaches for ${forbidden}`).not.toContain(forbidden);
    }
  });
});

describe("the page reads like a bank statement (owner's ALAT model)", () => {
  it("is a white page: no full-width colour band behind the logo", () => {
    expect(RENDER).not.toContain("doc.rect(0, 0, doc.page.width");
  });

  it("puts the logo in both top corners", () => {
    expect(RENDER).toMatch(/mark\(left, 18, 34, BRAND\)/);
    expect(RENDER).toMatch(/mark\(right - 30, 18, 32, BRAND_ACCENT\)/);
  });

  it("titles it Account Statement, or Card Statement for a card", () => {
    expect(RENDER).toContain('data.card ? "Card Statement" : "Account Statement"');
  });

  it("heads the name and the summary in the brand colour", () => {
    expect(RENDER).toContain('fillColor(BRAND).text("Account Name"');
    expect(RENDER).toContain('fillColor(BRAND).text("Summary"');
  });

  it("lays the account facts out in three columns, in the model's order", () => {
    const labels = [
      '"Address"', '"Account Number"', '"Account Type"',
      '["Current Balance"', '["Total Credit"', '["Credit Count"',
      '["Effective Available Balance"', '["Total Debit"', '["Debit Count"',
    ];
    let at = 0;
    for (const l of labels) {
      const i = RENDER.indexOf(l, at);
      expect(i, `${l} is missing or out of order`).toBeGreaterThan(-1);
      at = i;
    }
  });

  it("prints the address in capitals, or says it is not on file", () => {
    expect(RENDER).toContain('data.customer.address.trim().toUpperCase() : "Not on file"');
  });

  it("marks an available balance that is on hold", () => {
    expect(RENDER).toContain('data.balances?.restricted ? "  (on hold)" : ""');
  });

  it("keeps the verification QR in the rounded panel beside the facts", () => {
    expect(RENDER).toContain("doc.roundedRect(panelX, factsTop, panel, panel, 12)");
    expect(RENDER).toContain('"Scan to verify"');
  });

  it("puts the five summary figures in one tinted, rounded box", () => {
    expect(RENDER).toContain("doc.roundedRect(left, y, width, boxH, 10).lineWidth(0.9).fillAndStroke(PANEL_TINT, BRAND)");
    const block = RENDER.slice(RENDER.indexOf("const summary:"), RENDER.indexOf("const boxH"));
    for (const l of ["Opening Balance", "Closing Balance", "Date Printed", "Start Date", "End Date"]) {
      expect(block).toContain(l);
    }
  });

  it("closes with the help bar and the website", () => {
    expect(RENDER).toContain('text("Need help? "');
    expect(RENDER).toContain("ISSUER.supportEmail");
    const close = RENDER.slice(RENDER.indexOf('text("Need help? "'));
    expect(close).toContain(".text(`${ISSUER.website.replace(");
  });
});

describe("the table", () => {
  it("is Date | Reference Number | Transaction Details | Credit | Debit | Balance", () => {
    expect(COLS.map((c) => c.label)).toEqual(["Date", "Reference Number", "Transaction Details", "Credit", "Debit", "Balance"]);
    for (const key of ["date", "ref", "desc"]) expect(COLS.find((c) => c.key === key)!.align).toBe("left");
    for (const key of ["credit", "debit", "balance"]) expect(COLS.find((c) => c.key === key)!.align).toBe("right");
  });

  it("fits the page exactly, with nothing over the margin", () => {
    const total = COLS.reduce((s, c) => s + c.w, 0);
    expect(total).toBeLessThanOrEqual(CONTENT_WIDTH);
    expect(total).toBeGreaterThan(CONTENT_WIDTH - 2);
  });

  it("names the currency in the money headings and omits it from the figures", () => {
    expect(RENDER).toContain("return `${c.label}(${sym})`;");
    expect(format.columnAmount(1_234.5)).toBe("1,234.50");
  });

  it("has no stripes and no rules between rows, like the model", () => {
    expect(RENDER).not.toContain("fill(ZEBRA)");
    const rowLoop = RENDER.slice(RENDER.indexOf("for (const r of data.rows)"), RENDER.indexOf("if (data.rows.length === 0)"));
    expect(rowLoop).not.toMatch(/\.stroke\(\)/);
  });

  it("repeats the column header on every page, and once more at the end", () => {
    expect(RENDER).toMatch(/doc\.addPage\(\);\s*y = header\(doc\.page\.margins\.top\);/);
    expect(RENDER).toContain("y = header(y + 4) + 10;");
  });

  it("breaks the date where the model breaks it: \"01-Sep-\" over \"2026\"", () => {
    expect(format.statementDate(new Date("2026-09-01T10:00:00Z"))).toBe("01-Sep-2026");
    expect(RENDER).toContain('d.lastIndexOf("-")');
  });

  it("measures a wrapped description, so it never runs into the next row", () => {
    expect(RENDER).toContain("doc.heightOfString(details, { width: descW, lineGap: 2 })");
  });

  it("shrinks a figure that would not fit, instead of wrapping or spilling", () => {
    expect(RENDER).toMatch(/while \(size > 5\.5 && doc\.fontSize\(size\)\.widthOfString\(text\) > w\) size -= 0\.25;/);
    expect(RENDER).toContain("fit(text, x + 4, cy, col.w - 12, col.align)");
  });

  it("prints the reference in full, wrapping a long one inside its column and sizing the row to it", () => {
    expect(RENDER).toContain("const refText = breakableReference(statementReference(r.reference));");
    expect(RENDER).toContain("doc.text(refText, x + 8, cy, { width: refW, lineGap: 2 });");
    expect(RENDER).toContain("const rowH = Math.max(2 * LINE_H + 2, descH, refH) + 11;");
    expect(SRC).not.toMatch(/shortReference\(r\.reference\)/);
  });

  it("fits a seven-figure amount at full size in every money column", async () => {
    const PDFDocument = (await import("pdfkit")).default;
    const doc = new PDFDocument({ size: "A4" });
    doc.registerFont("M", join(format.fontDir(), "Inter-Regular.ttf"));
    const w = doc.font("M").fontSize(8).widthOfString("9,999,999.99");
    for (const key of ["credit", "debit", "balance"]) {
      expect(COLS.find((c) => c.key === key)!.w - 12, key).toBeGreaterThanOrEqual(w);
    }
  });

  it("never shortens a reference", () => {
    const uuid = "3f2b9c1a-7d4e-4f6a-9b2c-1e5d7a9c3b1f";
    expect(format.statementReference(uuid)).toBe(displayReferenceFromUuid(uuid));
    expect(format.statementReference("PPXR4M2K9QAB7D")).toBe("PPXR4M2K9QAB7D");
    const long = "PP-1761234567890-12345678-bf9ddea9";
    expect(format.statementReference(long)).toBe(long);
    expect(format.statementReference(null)).toBe("—");
  });
});

describe("every page", () => {
  it("carries the stamp and the page line", () => {
    expect(PAGE_PASS).toContain("for (let i = range.start; i < range.start + total; i++)");
    expect(PAGE_PASS).toContain("ISSUER.headOffice.toUpperCase()");
    expect(PAGE_PASS).toContain("`Page ${i - range.start + 1} of ${total} · Official Computer-Generated Document`");
    expect(PAGE_PASS).toContain("legalDisclaimer(data.period.generatedAt)");
  });

  it("keeps the page line clear of the stamp", () => {
    expect(PAGE_PASS).toContain("const footW = sx - left - 16;");
  });

  it("leaves room for the stamp under the last row", () => {
    expect(SRC).toContain("const contentBottom = () => doc.page.height - FOOTER_RESERVE;");
  });
});

describe("it still survives the inputs that break renderers", () => {
  it("paginates a long statement", async () => {
    expect(pageCount(await render(statement(34)))).toBeGreaterThan(1);
  });

  it("renders with no rows", async () => {
    expect((await render(statement(0))).subarray(0, 5).toString("latin1")).toBe("%PDF-");
  });

  it("renders with no verification reference", async () => {
    const pdf = await render(statement(3, { verificationReference: null, qrPng: null } as any));
    expect(pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
  });

  it("renders with unavailable balances, a hold, and an eight-figure amount", async () => {
    const big = statement(2);
    big.rows[0]!.debit = 12_345_678.9;
    const pdf = await render({
      ...big,
      balancesUnavailable: true,
      openingBalance: null,
      closingBalance: null,
      balances: { current: 2780.18, available: 0, restricted: true },
    } as any);
    expect(pdf.subarray(-6).toString()).toContain("%%EOF");
  });
});

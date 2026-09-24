import { Writable } from "node:stream";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, it, expect, beforeAll } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { renderStatementPdf, COLS, CONTENT_WIDTH } = await import("../statements.js");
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

describe("the engine is already vector, and stays that way", () => {
  it("embeds a TrueType subset rather than rasterising type", async () => {
    const pdf = (await render(statement(4))).toString("latin1");
    expect(pdf).toContain("/FontFile2");
  });

  it("draws the brand mark as paths, not as a placed image", () => {
    expect(SRC).toContain('doc.path(d).fill(ON_BRAND)');
    expect(SRC).toContain("M32 5.5 L48.5 22");
  });

  it("has no canvas or headless-browser step anywhere in the pipeline", () => {
    for (const forbidden of ["puppeteer", "playwright", "node-canvas", "createCanvas", "toDataURL"]) {
      expect(SRC, `the renderer reaches for ${forbidden}`).not.toContain(forbidden);
    }
  });
});

describe("the masthead", () => {
  it("runs the brand bar to the paper edge", () => {
    expect(SRC).toContain("doc.rect(0, 0, doc.page.width, bandH).fill(BRAND)");
  });

  it("carries a vibrant accent stripe, with the legible colour behind the type", () => {
    expect(SRC).toContain("doc.rect(0, bandH - 3, doc.page.width, 3).fill(BRAND_ACCENT)");
  });

  it("draws the mark in white, with no chip behind it", () => {
    expect(SRC).not.toMatch(/roundedRect\(markX, markY, 30, 30, 8\)\.fill\(ON_BRAND\)/);
    expect(SRC).toContain("fill(ON_BRAND)");
  });

  it("sets the document title bold, and larger than the address block", () => {
    const title = SRC.match(/font\(fonts\.bold\)\.fontSize\((\d+)\)\.fillColor\(ON_BRAND\)\s*\n?\s*\.text\("STATEMENT OF ACCOUNT"/);
    expect(title, "the title is not set in the bold face").toBeTruthy();
    expect(Number(title![1])).toBeGreaterThanOrEqual(11);
  });
});

describe("the summary is four bordered cards", () => {
  it("draws one rounded card per metric, each with its own border", () => {
    expect(SRC).toContain("doc.roundedRect(x, y, cardW, cardH, 7)");
    expect(SRC).toContain("fillAndStroke(ON_BRAND, CARD_LINE)");
  });

  it("carries exactly the four figures the brief names, in order", () => {
    const block = SRC.slice(SRC.indexOf("const cards:"), SRC.indexOf("const cardW"));
    for (const label of [
      "OPENING BALANCE",
      "TOTAL MONEY IN",
      "TOTAL MONEY OUT",
      "CLOSING BALANCE",
    ]) {
      expect(block, `${label} is missing from the summary`).toContain(label);
    }
    expect(block.indexOf("OPENING")).toBeLessThan(block.indexOf("TOTAL MONEY IN"));
    expect(block.indexOf("TOTAL MONEY OUT")).toBeLessThan(block.indexOf("CLOSING"));
  });

  it("is no longer one tinted slab divided by hairlines", () => {
    expect(SRC).not.toContain("doc.roundedRect(left, y, width, boxH, 6).fill(BRAND_TINT)");
  });

  it("shrinks a figure that would not fit rather than wrapping it out of its card", () => {
    expect(SRC).toMatch(/while \(size > [\d.]+ && doc\.fontSize\(size\)\.widthOfString\(value\) > box\) size -=/);
  });
});

describe("typography", () => {
  it("sets body type at 10pt", () => {
    expect(SRC).toMatch(/const BODY_PT = 10;/);
  });

  it("uses #1F2937 for ink", () => {
    expect(format.INK).toBe("#1F2937");
  });

  it("no longer sets the fee column, the channel or the reference in grey", () => {
    const rowBlock = SRC.slice(SRC.indexOf("const descX = x;"), SRC.indexOf("if (r.status !== \"Successful\")"));
    expect(rowBlock).not.toContain("fillColor(MUTED)");
    expect(rowBlock).toContain("fillColor(INK)");
  });

  it("keeps MUTED for column headings, which is what it is for", () => {
    const header = SRC.slice(SRC.indexOf("function header(atY"), SRC.indexOf("return atY + 19"));
    expect(header).toContain("fillColor(MUTED)");
  });
});

describe("the table", () => {
  it("is six columns: date and description left, the four figures right", () => {
    expect(COLS.map((c) => c.key)).toEqual(["date", "desc", "debit", "credit", "fee", "balance"]);
    expect(COLS.find((c) => c.key === "date")!.align).toBe("left");
    expect(COLS.find((c) => c.key === "desc")!.align).toBe("left");
    for (const key of ["debit", "credit", "fee", "balance"]) {
      expect(COLS.find((c) => c.key === key)!.align, `${key} must be right-aligned`).toBe("right");
    }
  });

  it("fits the page exactly, with nothing over the margin", () => {
    const total = COLS.reduce((s, c) => s + c.w, 0);
    expect(total).toBeLessThanOrEqual(CONTENT_WIDTH);
    expect(total).toBeGreaterThan(CONTENT_WIDTH - 5);
  });

  it("stripes every second row at #F9FAFB", () => {
    expect(format.ZEBRA).toBe("#F9FAFB");
    expect(SRC).toContain("doc.rect(left, y, width, rowH).fill(ZEBRA)");
  });

  it("restarts the striping on each page, so a break does not read as a split row", () => {
    const pageBreak = SRC.slice(SRC.indexOf("if (y + rowH > contentBottom())"), SRC.indexOf("if (zebra)"));
    expect(pageBreak).toContain("zebra = false");
  });

  it("omits the currency symbol in the money columns, which is what paid for 10pt", () => {
    expect(SRC).toContain("const cell = (n: number | null | undefined) => columnAmount(n);");
    expect(format.columnAmount(1_234.5)).toBe("1,234.50");
    expect(format.columnAmount(1_234.5)).not.toContain(format.NAIRA);
    expect(format.columnAmount(null)).toBe("");
  });

  it("keeps the symbol on the summary figures, which are read on their own", () => {
    expect(format.money(1_234.5)).toContain(format.NAIRA);
  });

  it("still prints the channel and the reference, on the row", () => {
    expect(SRC).toContain("const provenance = [r.channel, shortReference(r.reference)]");
  });
});

describe("verification is on every page", () => {
  let twoPage: string;
  beforeAll(async () => {
    twoPage = (await render(statement(34))).toString("latin1");
  });

  it("produces more than one page for a long statement", () => {
    const pages = twoPage.match(/\/Type\s*\/Page[^s]/g) ?? [];
    expect(pages.length).toBeGreaterThan(1);
  });

  it("draws the QR inside the per-page footer pass, not once at the end", () => {
    const footerPass = SRC.slice(SRC.indexOf("for (let i = range.start;"));
    expect(footerPass).toContain("doc.image(data.qrPng!");
    expect(footerPass).toContain("const qrFooter = 30");
  });

  it("keeps the footer text clear of the QR", () => {
    expect(SRC).toContain("const footerTextW = width - (hasQr ? qrFooter + 10 : 0)");
  });

  it("still renders when no QR could be issued", () => {
    const footerPass = SRC.slice(SRC.indexOf("for (let i = range.start;"));
    expect(footerPass).toContain("if (hasQr)");
  });
});

describe("the legal footer", () => {
  it("is the exact sentence required, with pagination inside it", () => {
    expect(SRC).toContain(
      '`Generated by PulsePay (ENICE Group) · Page ${i - range.start + 1} of ${total} · ` +',
    );
    expect(SRC).toContain('"Official Computer-Generated Document"');
  });

  it("stays on one line, so it cannot push a page onto the document", () => {
    const at = SRC.indexOf("Generated by PulsePay (ENICE Group)");
    expect(SRC.slice(at, at + 400)).toContain("lineBreak: false");
  });

  it("appears on every page", async () => {
    const pdf = await render(statement(34));
    const pages = (pdf.toString("latin1").match(/\/Type\s*\/Page[^s]/g) ?? []).length;
    expect(pages).toBeGreaterThan(1);
    const footerPass = SRC.slice(SRC.indexOf("const range = doc.bufferedPageRange();"));
    expect(footerPass).toContain("for (let i = range.start; i < range.start + total; i++)");
  });
});

describe("it still survives the inputs that break renderers", () => {
  it("renders with no rows", async () => {
    const pdf = await render(statement(0));
    expect(pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
  });

  it("renders with no verification reference", async () => {
    const pdf = await render(statement(3, { verificationReference: null, qrPng: null } as any));
    expect(pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
  });

  it("renders with unavailable balances", async () => {
    const pdf = await render(
      statement(3, { balancesUnavailable: true, openingBalance: null, closingBalance: null } as any),
    );
    expect(pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
  });
});

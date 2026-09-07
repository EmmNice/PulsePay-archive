/**
 * The Tier-1 statement redesign, and the trade that paid for it.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## What was asked for, and what was already true
 *
 * The brief asked for a "vector-based PDF generation engine" to replace "low-quality HTML-to-image
 * canvas exports". There were none: this has always been pdfkit drawing vector paths and embedding
 * a TrueType subset. There is no canvas, no puppeteer and no rasterisation anywhere in the pipeline,
 * so the mark and every glyph are already resolution-independent — they print at whatever the device
 * can do rather than at 300 DPI or any other fixed ceiling. Nothing needed replacing; the tests
 * below pin that it stays that way.
 *
 * ## What actually changed
 *
 *   · A full-bleed brand bar with the WHITE mark on it, and the document's own title set bold at
 *     11pt — it was 8.5pt regular, smaller than the address block beside it.
 *   · Four separate bordered metric cards instead of one tinted slab divided by hairlines.
 *   · Body type from 7.5pt to 10pt, and `#1F2937` throughout — no grey-500 body copy.
 *   · Zebra striping at `#F9FAFB`.
 *   · A verification QR on EVERY page, not one panel at the end.
 *   · The exact legal footer the brief specifies.
 *
 * ## The trade, stated plainly
 *
 * 10pt does not fit eight columns on A4 portrait. It fits SIX. Channel and Reference lost their
 * columns and are now set beneath the description inside its cell, and the money columns dropped the
 * naira sign — the currency is stated twice elsewhere, which is what every bank statement does. That
 * is where the 33% increase in body size came from, and these tests are what stop it being quietly
 * given back.
 */
import { Writable } from "node:stream";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, it, expect, beforeAll } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { renderStatementPdf, COLS, CONTENT_WIDTH } = await import("../statements.js");
const format = await import("../statement-format.js");

type StatementData = Parameters<typeof renderStatementPdf>[0];

/** The renderer's source, comment-stripped, for the assertions that are about intent. */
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
    // A minimal valid PNG, so the image-embedding path runs without pulling in a QR library.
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
    /*
     * `/FontFile2` is an embedded TrueType programme. Its presence is what makes every glyph
     * resolution-independent — and what lets the document carry the naira sign at all, which
     * pdfkit's built-in Helvetica cannot.
     */
    const pdf = (await render(statement(4))).toString("latin1");
    expect(pdf).toContain("/FontFile2");
  });

  it("draws the brand mark as paths, not as a placed image", () => {
    /*
     * The mark is three SVG path strings from the app's own component, handed to pdfkit's path
     * support. A raster would be the thing the brief was worried about — it would soften on paper
     * and could drift from the logo in the product.
     */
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
    // From x=0 to the page width, outside the margins — not a panel floating in a white frame.
    expect(SRC).toContain("doc.rect(0, 0, doc.page.width, bandH).fill(BRAND)");
  });

  it("carries a vibrant accent stripe, with the legible colour behind the type", () => {
    /*
     * The bar is the DEEP coral because white on it is 5.51:1; white on the bright coral is about
     * 3.4:1 and fails AA. The vibrancy goes into a stripe along the base, where nothing has to be
     * read on top of it. A contrast decision, not a taste one.
     */
    expect(SRC).toContain("doc.rect(0, bandH - 3, doc.page.width, 3).fill(BRAND_ACCENT)");
  });

  it("draws the mark in white, with no chip behind it", () => {
    // It used to sit in a white rounded box with the symbol in two coral tones inside — a logo in a
    // sticker on top of a coloured bar.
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
    /*
     * The cards are a fixed height. pdfkit would silently wrap an over-wide amount onto a second
     * line, i.e. draw it half outside the card, and the widest balance plus a minus sign is over-wide.
     */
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
    /*
     * "No light grey body text" — the rule that came with the palette change. MUTED is for LABELS
     * now: column headings and the small caps over a metric. These three were the offenders, and the
     * fee is the worst of them: a real charge against the customer's money, set in grey-500 at 7pt.
     */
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
    // And is not wastefully narrow either — this is a deliberate near-exact fit.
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
    // And blank, not zero, for an absent value — those mean different things on a statement.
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
    // 34 rows at ~44pt each is comfortably more than one A4 page of table.
    twoPage = (await render(statement(34))).toString("latin1");
  });

  it("produces more than one page for a long statement", () => {
    const pages = twoPage.match(/\/Type\s*\/Page[^s]/g) ?? [];
    expect(pages.length).toBeGreaterThan(1);
  });

  it("draws the QR inside the per-page footer pass, not once at the end", () => {
    /*
     * The panel at the end was the wrong place for it: pages get separated. A landlord photocopies
     * page 2, an embassy files page 1 — any page that leaves the set carried no way to check it was
     * genuine, so the document's verifiability depended on it being stapled.
     */
    const footerPass = SRC.slice(SRC.indexOf("for (let i = range.start;"));
    expect(footerPass).toContain("doc.image(data.qrPng!");
    expect(footerPass).toContain("const qrFooter = 30");
  });

  it("keeps the footer text clear of the QR", () => {
    // A long line running under the code is a line nobody can read and a code nothing can scan.
    expect(SRC).toContain("const footerTextW = width - (hasQr ? qrFooter + 10 : 0)");
  });

  it("still renders when no QR could be issued", () => {
    // The statement is valid without one. It must not fail to render because verification did.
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
    /*
     * Wrapped, the second half would fall below the page edge and pdfkit would helpfully add a page
     * for it — after `total` was already fixed, which is how footers came to read "Page 1 of 1" on a
     * ten-page document.
     */
    const at = SRC.indexOf("Generated by PulsePay (ENICE Group)");
    expect(SRC.slice(at, at + 400)).toContain("lineBreak: false");
  });

  it("appears on every page", async () => {
    const pdf = await render(statement(34));
    const pages = (pdf.toString("latin1").match(/\/Type\s*\/Page[^s]/g) ?? []).length;
    expect(pages).toBeGreaterThan(1);
    // The footer pass iterates the buffered range, so it cannot stamp a subset.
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

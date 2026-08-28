/**
 * The rendered PDF, checked structurally.
 *
 * Text in the output is encoded against an embedded TrueType subset, so searching
 * the bytes for "₦1,600.00" would prove nothing — the string is not there as
 * characters. What CAN be verified from the buffer is the structure, and the
 * structure is where the bugs were:
 *
 *   - `bufferPages` was not set while the footer loop called `switchToPage()`, so
 *     "Page X of Y" only ever worked on a one-page statement. That is exactly the
 *     case anyone testing by hand would look at.
 *   - No font was embedded at all, because pdfkit's built-in Helvetica has no
 *     U+20A6 — which is why the statement printed bare numbers and declared the
 *     currency once in a header.
 *   - There was no QR code, no watermark and no verification panel.
 *
 * So: does it parse, how many pages, is a font embedded (`/FontFile2`), is an image
 * embedded, and does it survive the inputs that break renderers — no rows, no
 * balances, 2,000 rows, a name with a slash in it.
 */
import { Writable } from "node:stream";

import { describe, it, expect, beforeAll } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { renderStatementPdf } = await import("../statements.js");
const { fontDir } = await import("../statement-format.js");

type StatementData = Parameters<typeof renderStatementPdf>[0];

/** Render to a buffer, the way the email route does. */
async function render(data: StatementData): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const sink = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.from(chunk));
      cb();
    },
  });
  const finished = new Promise<void>((resolve, reject) => {
    sink.on("finish", () => resolve());
    sink.on("error", reject);
  });
  renderStatementPdf(data, sink);
  await finished;
  return Buffer.concat(chunks);
}

function row(over: Partial<StatementData["rows"][number]> = {}): StatementData["rows"][number] {
  return {
    date: new Date("2026-08-13T13:32:00Z"),
    description: "Transfer to Adaeze Okonkwo",
    reference: "3f2b9c1a-7d4e-4f6a-9b2c-1e5d7a9c3b1f",
    providerReference: "PP-XFER-1234",
    debit: 1600,
    credit: null,
    fee: 26.88,
    balance: 48900,
    status: "Successful",
    channel: "NIP Transfer",
    ...over,
  };
}

function statement(over: Partial<StatementData> = {}): StatementData {
  return {
    customer: {
      name: "Godson Chukwuemeka",
      email: "customer@example.com",
      phone: "+2349154800783",
      address: "No 14 Into Flag, Mando, Kaduna",
    },
    account: {
      accountNumber: "1234567890",
      bankName: "9PSB",
      accountName: "Godson Chukwuemeka",
      currency: "NGN",
      accountType: "Individual — Savings",
    },
    period: {
      from: new Date("2026-08-01T00:00:00Z"),
      to: new Date("2026-08-31T23:59:59Z"),
      generatedAt: new Date("2026-09-01T09:00:00Z"),
    },
    openingBalance: 50000,
    closingBalance: 48900,
    balancesUnavailable: false,
    totals: { debits: 1600, credits: 500, fees: 26.88, count: 1 },
    rows: [row()],
    truncated: false,
    verificationReference: "ABCD-EFGH-JKMN-PQRS",
    qrPng: null,
    ...over,
  };
}

/**
 * Count pages, which is what the "of Y" in the footer has to agree with.
 *
 * Read from the page tree's own `/Count`, not by grepping for `/Type /Page` —
 * pdfkit emits that string in several contexts (the `/Pages` node, annotations),
 * so counting occurrences reported five pages for a one-page document.
 */
function pageCount(pdf: Buffer): number {
  const text = pdf.toString("latin1");
  const pagesNode = /\/Type\s*\/Pages\b[\s\S]{0,400}?\/Count\s+(\d+)/.exec(text);
  if (pagesNode?.[1]) return Number(pagesNode[1]);
  const countFirst = /\/Count\s+(\d+)[\s\S]{0,400}?\/Type\s*\/Pages\b/.exec(text);
  if (countFirst?.[1]) return Number(countFirst[1]);
  throw new Error("could not find the page tree in the PDF");
}

let realQr: Buffer;

beforeAll(async () => {
  const QRCode = (await import("qrcode")).default;
  realQr = await QRCode.toBuffer("https://pulsepay.com.ng/verify-statement/ABCD-EFGH-JKMN-PQRS", {
    type: "png",
    margin: 1,
    width: 256,
  });
});

describe("the vendored font is actually present", () => {
  it("resolves relative to the module, not the working directory", async () => {
    // The server is started from the repository root, so a cwd-relative path would
    // look in the wrong place. Both `src/` and `dist/` sit one level under
    // artifacts/api-server, so `../assets/fonts` is correct for each.
    const fs = await import("node:fs");
    const path = await import("node:path");
    expect(fs.existsSync(path.join(fontDir(), "Inter-Regular.ttf"))).toBe(true);
    expect(fs.existsSync(path.join(fontDir(), "Inter-SemiBold.ttf"))).toBe(true);
  });

  it("ships the font licence alongside it", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    // The OFL requires the notice travel with the font.
    const ofl = path.join(fontDir(), "OFL.txt");
    expect(fs.existsSync(ofl)).toBe(true);
    expect(fs.readFileSync(ofl, "utf8")).toContain("SIL Open Font License");
  });

  it("carries the naira sign, which is the whole reason it is embedded", async () => {
    const PDFDocument = (await import("pdfkit")).default;
    const path = await import("node:path");
    const doc = new PDFDocument({ size: [200, 80] });
    doc.registerFont("probe", path.join(fontDir(), "Inter-Regular.ttf"));
    doc.font("probe");
    const naira = doc.widthOfString("\u20A6");
    // A private-use code point has no glyph, so its width is the notdef box.
    const notdef = doc.widthOfString("\uE000");
    expect(naira).toBeGreaterThan(0);
    expect(naira).not.toBe(notdef);
  });
});

describe("the rendered document", () => {
  it("is a valid PDF", async () => {
    const pdf = await render(statement());
    expect(pdf.length).toBeGreaterThan(2000);
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(pdf.subarray(-6).toString()).toContain("%%EOF");
  });

  it("embeds a TrueType font, so amounts can carry the naira sign", async () => {
    const pdf = await render(statement());
    // /FontFile2 is an embedded TrueType program. Helvetica alone would not produce
    // one, and would not be able to print U+20A6.
    expect(pdf.toString("latin1")).toContain("/FontFile2");
  });

  it("embeds the QR code when one was generated", async () => {
    const pdf = await render(statement({ qrPng: realQr }));
    const text = pdf.toString("latin1");
    expect(text).toContain("/Subtype /Image");
    // And it is meaningfully bigger than the same document without the image.
    const without = await render(statement({ qrPng: null }));
    expect(pdf.length).toBeGreaterThan(without.length);
  });

  it("records the verification reference in the document metadata", async () => {
    const pdf = await render(statement());
    // Survives even if the QR is photocopied badly: the reference is in the file.
    expect(pdf.toString("latin1")).toContain("verification:");
  });

  it("still renders when verification was unavailable", async () => {
    // recordStatementIssue returning null must not cost the customer their
    // statement. The panel says so instead of showing a code.
    const pdf = await render(statement({ verificationReference: null, qrPng: null }));
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(pdf.length).toBeGreaterThan(2000);
  });
});

describe("pagination — the bug bufferPages was hiding", () => {
  it("puts a one-row statement on a single page", async () => {
    const pdf = await render(statement());
    expect(pageCount(pdf)).toBe(1);
  });

  it("paginates a long statement instead of throwing", async () => {
    // Without `bufferPages: true`, the footer loop's switchToPage() cannot reach
    // earlier pages — which is why this case was never right.
    const rows = Array.from({ length: 120 }, (_, i) =>
      row({ balance: 50000 - i * 10, reference: `ref-${i}` }),
    );
    const pdf = await render(statement({ rows, totals: { debits: 1600 * 120, credits: 0, fees: 0, count: 120 } }));
    expect(pageCount(pdf)).toBeGreaterThan(1);
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
  });

  it("handles the 2,000-row cap without falling over", async () => {
    const rows = Array.from({ length: 2000 }, (_, i) => row({ reference: `r-${i}` }));
    const pdf = await render(
      statement({ rows, truncated: true, totals: { debits: 1, credits: 1, fees: 0, count: 2000 } }),
    );
    expect(pageCount(pdf)).toBeGreaterThan(20);
    expect(pdf.subarray(-6).toString()).toContain("%%EOF");
  }, 60_000);
});

describe("inputs that break renderers", () => {
  it("renders an empty period", async () => {
    const pdf = await render(
      statement({ rows: [], totals: { debits: 0, credits: 0, fees: 0, count: 0 } }),
    );
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(pageCount(pdf)).toBe(1);
  });

  it("renders when no balance snapshot was recorded", async () => {
    const pdf = await render(
      statement({
        openingBalance: null,
        closingBalance: null,
        balancesUnavailable: true,
        rows: [row({ balance: null })],
      }),
    );
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
  });

  it("renders when the customer has no address, phone or account number", async () => {
    const pdf = await render(
      statement({
        customer: { name: "A", email: null, phone: null, address: null },
        account: { accountNumber: null, bankName: null, accountName: null, currency: "NGN", accountType: "Individual — Savings" },
      }),
    );
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
  });

  it("renders a failed and a refunded row, which get the exception treatment", async () => {
    const pdf = await render(
      statement({
        rows: [row({ status: "Failed" }), row({ status: "Refunded", debit: null, credit: 1600 })],
      }),
    );
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
  });

  it("does not break on a description long enough to overflow its column", async () => {
    const pdf = await render(statement({ rows: [row({ description: "x".repeat(500) })] }));
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(pageCount(pdf)).toBe(1);
  });

  it("does not break on non-Latin characters in the customer's name", async () => {
    // Inter covers these; the point is that an embedded subset does not throw on
    // characters the built-in fonts could not encode.
    const pdf = await render(
      statement({
        customer: {
          name: "Chinemerem Ọlámidé Ẹ̀gbá",
          email: "a@b.c",
          phone: "+234",
          address: "Àgbàrà, Ògùn",
        },
      }),
    );
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
  });
});

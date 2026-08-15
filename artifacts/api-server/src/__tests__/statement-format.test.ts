/**
 * The formatting rules a bank statement is expected to follow.
 *
 * These are unit tests on purpose. Once an embedded TrueType subset is in the PDF,
 * the text is encoded as glyph ids, so grepping the bytes for "₦1,600.00" proves
 * nothing — the only honest way to pin the rules is to test the functions that
 * produce the strings, and to check the PDF's structure separately
 * (statement-pdf.test.ts).
 */
import { describe, it, expect } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const {
  ISSUER,
  NAIRA,
  accountTypeLabel,
  cellMoney,
  channelOf,
  dateTime,
  legalDisclaimer,
  money,
  shortDate,
  shortReference,
  verificationUrl,
} = await import("../statement-format.js");

describe("corporate identity on the document", () => {
  it("carries the registration number, head office, support email and website", () => {
    expect(ISSUER.rcNumber).toBe("RC: 9753253");
    expect(ISSUER.headOffice).toBe("ENICEHQ, Abuja, Nigeria");
    expect(ISSUER.supportEmail).toBe("info@pulsepay.com.ng");
    expect(ISSUER.website).toBe("https://pulsepay.com.ng");
    expect(ISSUER.legalName).toContain("Limited");
  });

  it("builds a verification URL that a QR code can carry", () => {
    expect(verificationUrl("ABCD-EFGH-JKMN-PQRS")).toBe(
      "https://pulsepay.com.ng/verify-statement/ABCD-EFGH-JKMN-PQRS",
    );
  });

  it("does not double up the slash when the base URL has one", () => {
    expect(verificationUrl("A-B-C-D", "https://pulsepay.com.ng/")).toBe(
      "https://pulsepay.com.ng/verify-statement/A-B-C-D",
    );
  });
});

describe("money", () => {
  it("prints the naira sign, two decimals and thousands separators", () => {
    expect(money(1600)).toBe(`${NAIRA}1,600.00`);
    expect(money(1600.5)).toBe(`${NAIRA}1,600.50`);
    expect(money(250000.5)).toBe(`${NAIRA}250,000.50`);
    expect(money(0)).toBe(`${NAIRA}0.00`);
    expect(money(1234567.89)).toBe(`${NAIRA}1,234,567.89`);
  });

  it("always shows exactly two decimal places", () => {
    expect(money(5)).toBe(`${NAIRA}5.00`);
    expect(money(5.1)).toBe(`${NAIRA}5.10`);
    // Rounds to the kobo rather than printing a third place.
    expect(money(5.129)).toBe(`${NAIRA}5.13`);
  });

  it("puts the minus sign outside the currency symbol", () => {
    // "-₦500.00", not "₦-500.00".
    expect(money(-500)).toBe(`-${NAIRA}500.00`);
  });

  it("falls back to NGN when no naira glyph is available", () => {
    // The Helvetica path: WinAnsiEncoding has no U+20A6, so the prefix changes
    // rather than the document failing to render.
    expect(money(1600, { naira: false })).toBe("NGN 1,600.00");
  });

  it("distinguishes an unrecorded balance from a zero balance", () => {
    // The single most important distinction on a statement.
    expect(money(null)).toBe("—");
    expect(money(undefined)).toBe("—");
    expect(money(0)).toBe(`${NAIRA}0.00`);
  });

  it("refuses to print a non-finite amount as a number", () => {
    expect(money(NaN)).toBe("—");
    expect(money(Infinity)).toBe("—");
  });

  it("leaves a table cell blank rather than dashed when there is no value", () => {
    // A dash in every empty Debit cell makes the column unreadable; the dash is
    // reserved for a balance that was not recorded.
    expect(cellMoney(null)).toBe("");
    expect(cellMoney(undefined)).toBe("");
    expect(cellMoney(0)).toBe(`${NAIRA}0.00`);
    expect(cellMoney(1600)).toBe(`${NAIRA}1,600.00`);
  });
});

describe("dates", () => {
  const when = new Date("2026-08-13T13:32:07.000Z"); // 14:32 in Lagos (UTC+1)

  it("prints the exact time alongside the date", () => {
    expect(dateTime(when)).toBe("13 Aug 2026, 14:32");
  });

  it("uses Lagos time regardless of the server's timezone", () => {
    // 23:30 UTC is 00:30 the NEXT DAY in Lagos. A statement must agree with what
    // the customer saw in the app, not with where the container happens to run.
    expect(dateTime(new Date("2026-08-13T23:30:00.000Z"))).toBe("14 Aug 2026, 00:30");
  });

  it("uses a 24-hour clock, so 14:32 is never mistaken for 02:32", () => {
    expect(dateTime(new Date("2026-08-13T13:32:00Z"))).not.toContain("PM");
    expect(dateTime(new Date("2026-08-13T01:05:00Z"))).toBe("13 Aug 2026, 02:05");
  });

  it("prints a date without a time where only the date is wanted", () => {
    expect(shortDate(when)).toBe("13 Aug 2026");
  });

  it("dashes a missing date rather than printing the epoch", () => {
    expect(dateTime(null)).toBe("—");
    expect(shortDate(null)).toBe("—");
  });
});

describe("references", () => {
  it("shortens a UUID to its first group — readable, and quotable over the phone", () => {
    // Not two groups: at 6.5pt that is 48pt against a 48pt column and pdfkit wrapped
    // every reference onto a second line. The first group is what a prefix search
    // resolves on anyway.
    expect(shortReference("3f2b9c1a-7d4e-4f6a-9b2c-1e5d7a9c3b1f")).toBe("3F2B9C1A");
  });

  it("keeps enough of the UUID to stay unique within an account", () => {
    // 8 hex characters is 4.3 billion values. Two different transactions must not
    // print the same reference.
    const a = shortReference("3f2b9c1a-7d4e-4f6a-9b2c-1e5d7a9c3b1f");
    const b = shortReference("3f2b9c1b-7d4e-4f6a-9b2c-1e5d7a9c3b1f");
    expect(a).not.toBe(b);
    expect(a).toHaveLength(8);
  });

  it("leaves an already-short provider reference alone", () => {
    expect(shortReference("PP-XFER-1234")).toBe("PP-XFER-1234");
    expect(shortReference("PP-CARD-1786812163220-ug0ge65r")).toBe("PP-CARD-1786812163220…");
  });

  it("dashes an absent reference", () => {
    expect(shortReference(null)).toBe("—");
    expect(shortReference("")).toBe("—");
    expect(shortReference("   ")).toBe("—");
  });

  it("never returns something too wide for the column", () => {
    const long = "x".repeat(200);
    expect(shortReference(long).length).toBeLessThanOrEqual(22);
  });
});

describe("channel", () => {
  it("names the rail the way every other Nigerian statement does", () => {
    expect(channelOf("bank_transfer")).toBe("NIP Transfer");
    expect(channelOf("card_funding")).toBe("Card Payment");
    expect(channelOf("electricity")).toBe("Utility");
    expect(channelOf("cable")).toBe("Utility");
    expect(channelOf("airtime")).toBe("Airtime");
    expect(channelOf("data")).toBe("Data");
    expect(channelOf("funding")).toBe("Bank Deposit");
    expect(channelOf("transfer_in")).toBe("P2P Transfer");
    expect(channelOf("transfer_out")).toBe("P2P Transfer");
    expect(channelOf("subscription")).toBe("Standing Order");
  });

  it("falls back on the shape of the type rather than printing a system code", () => {
    expect(channelOf("card_something_new")).toBe("Card Payment");
    expect(channelOf("some_transfer_variant")).toBe("Transfer");
    expect(channelOf("weird_new_fee")).toBe("Service Fee");
    expect(channelOf("totally_unknown")).toBe("Wallet");
    expect(channelOf("")).toBe("Wallet");
  });
});

describe("account type", () => {
  it("reads as a bank account class, not a database enum", () => {
    expect(accountTypeLabel("INDIVIDUAL")).toBe("Individual — Savings");
    expect(accountTypeLabel("BUSINESS")).toBe("Corporate / Business");
    expect(accountTypeLabel(null)).toBe("Individual — Savings");
  });
});

describe("the legal disclaimer", () => {
  const text = legalDisclaimer(new Date("2026-08-13T13:32:07Z"));

  it("says the document needs no signature, and when it was generated", () => {
    expect(text).toContain("computer-generated statement and requires no physical signature");
    expect(text).toContain("Valid for official purposes");
    expect(text).toContain("13 August 2026");
  });
});


describe("month boundaries are Lagos boundaries, not the server's", () => {
  it("starts at midnight Lagos, which is 23:00 UTC the day before", async () => {
    const { lagosMonthRange } = await import("../statement-format.js");
    const { from } = lagosMonthRange(2026, 8);
    expect(from.toISOString()).toBe("2026-07-31T23:00:00.000Z");
  });

  it("ends at 23:59:59.999 Lagos on the last day of the month", async () => {
    const { lagosMonthRange } = await import("../statement-format.js");
    const { to } = lagosMonthRange(2026, 8);
    expect(to.toISOString()).toBe("2026-08-31T22:59:59.999Z");
  });

  it("labels the period as the month the customer asked for", async () => {
    const { lagosMonthRange } = await import("../statement-format.js");
    const { from, to } = lagosMonthRange(2026, 8);
    // The bug: this read "01 Aug 2026 — 01 Sept 2026" on a UTC server.
    expect(shortDate(from)).toBe("01 Aug 2026");
    expect(shortDate(to)).toBe("31 Aug 2026");
  });

  it("makes consecutive months meet exactly, with no gap and no overlap", async () => {
    const { lagosMonthRange } = await import("../statement-format.js");
    const aug = lagosMonthRange(2026, 8);
    const sep = lagosMonthRange(2026, 9);
    // One millisecond between them: a transaction cannot fall into neither, and
    // cannot fall into both. Two consecutive statements reconcile.
    expect(sep.from.getTime() - aug.to.getTime()).toBe(1);
  });

  it("handles February in a leap year and a common year", async () => {
    const { lagosMonthRange } = await import("../statement-format.js");
    expect(shortDate(lagosMonthRange(2028, 2).to)).toBe("29 Feb 2028");
    expect(shortDate(lagosMonthRange(2026, 2).to)).toBe("28 Feb 2026");
  });

  it("handles December, where the next month rolls the year", async () => {
    const { lagosMonthRange } = await import("../statement-format.js");
    const dec = lagosMonthRange(2026, 12);
    expect(shortDate(dec.from)).toBe("01 Dec 2026");
    expect(shortDate(dec.to)).toBe("31 Dec 2026");
    expect(lagosMonthRange(2027, 1).from.getTime() - dec.to.getTime()).toBe(1);
  });

  it("does not depend on the server's timezone", async () => {
    // Computed from Date.UTC plus a fixed offset, because Nigeria is permanently
    // UTC+1 and has never observed daylight saving.
    const fs = await import("node:fs");
    const path = await import("node:path");
    const src = fs.readFileSync(
      path.resolve(__dirname, "..", "statement-format.ts"),
      "utf8",
    );
    const fn = src.slice(src.indexOf("export function lagosMonthRange"));
    const body = fn.slice(0, fn.indexOf("\n}"));
    expect(body).toContain("Date.UTC(");
    expect(body).not.toMatch(/new Date\(\s*year\s*,/);
  });
});

describe("the table fits on the page", () => {
  it("column widths do not exceed the content width", async () => {
    // They did: 564pt of columns in 515pt of content, so the Balance column — the
    // figure a reader checks first — was clipped off the right edge and read
    // "₦250,000.0". pdfkit does not complain about drawing past a margin.
    const { COLS, CONTENT_WIDTH } = await import("../statements.js");
    const total = COLS.reduce((sum, c) => sum + c.w, 0);
    expect(total).toBeLessThanOrEqual(CONTENT_WIDTH);
  });

  it("leaves the numeric columns wide enough for a seven-figure amount", async () => {
    const PDFDocument = (await import("pdfkit")).default;
    const path = await import("node:path");
    const { COLS } = await import("../statements.js");
    const { fontDir } = await import("../statement-format.js");

    const doc = new PDFDocument({ size: "A4" });
    doc.registerFont("bold", path.join(fontDir(), "Inter-SemiBold.ttf"));
    doc.font("bold").fontSize(7.5);
    // The widest amount a wallet can hold, formatted.
    const widest = doc.widthOfString(`${NAIRA}9,999,999.99`);

    for (const key of ["debit", "credit", "balance"]) {
      const col = COLS.find((c) => c.key === key)!;
      // 10pt of the column is padding (5 each side).
      expect(col.w - 10, `${key} column is too narrow for ${widest.toFixed(1)}pt`).toBeGreaterThanOrEqual(widest);
    }
  });

  it("leaves the Fees column wide enough for a four-figure fee", async () => {
    const PDFDocument = (await import("pdfkit")).default;
    const path = await import("node:path");
    const { COLS } = await import("../statements.js");
    const { fontDir } = await import("../statement-format.js");
    const doc = new PDFDocument({ size: "A4" });
    doc.registerFont("body", path.join(fontDir(), "Inter-Regular.ttf"));
    doc.font("body").fontSize(7);
    const fee = doc.widthOfString(`${NAIRA}1,234.56`);
    const col = COLS.find((c) => c.key === "fee")!;
    expect(col.w - 10).toBeGreaterThanOrEqual(fee);
  });

  it("leaves the Date & time column wide enough for a full timestamp", async () => {
    const PDFDocument = (await import("pdfkit")).default;
    const path = await import("node:path");
    const { COLS } = await import("../statements.js");
    const { fontDir } = await import("../statement-format.js");
    const doc = new PDFDocument({ size: "A4" });
    doc.registerFont("body", path.join(fontDir(), "Inter-Regular.ttf"));
    doc.font("body").fontSize(7);
    // Date and time are drawn with lineBreak:false, so a value that does not fit is
    // silently clipped rather than wrapped.
    const stamp = doc.widthOfString("13 Aug 2026, 14:32");
    const col = COLS.find((c) => c.key === "date")!;
    expect(col.w - 10).toBeGreaterThanOrEqual(stamp);
  });

  it("leaves the Channel column wide enough for its longest label", async () => {
    const PDFDocument = (await import("pdfkit")).default;
    const path = await import("node:path");
    const { COLS } = await import("../statements.js");
    const { fontDir, channelOf } = await import("../statement-format.js");
    const doc = new PDFDocument({ size: "A4" });
    doc.registerFont("body", path.join(fontDir(), "Inter-Regular.ttf"));
    doc.font("body").fontSize(6.5);

    const labels = [
      "bank_transfer", "transfer_out", "funding", "card_funding", "card_maintenance_fee",
      "airtime", "data", "electricity", "cable", "bill_refund", "subscription",
      "vault_deposit", "vault_break_penalty", "kyc_lookup_fee",
    ].map(channelOf);
    const widest = Math.max(...labels.map((l) => doc.widthOfString(l)));
    const col = COLS.find((c) => c.key === "channel")!;
    expect(col.w - 10, `widest channel label needs ${widest.toFixed(1)}pt`).toBeGreaterThanOrEqual(widest);
  });
});

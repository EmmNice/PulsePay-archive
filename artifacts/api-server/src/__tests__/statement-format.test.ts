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
  MAX_STATEMENT_DAYS,
  NAIRA,
  accountTypeLabel,
  cellMoney,
  channelOf,
  dateTime,
  lagosDayEnd,
  lagosDayStart,
  lagosYmd,
  legalDisclaimer,
  money,
  resolveStatementPeriod,
  shortDate,
  shortReference,
  statementFilename,
  statementPeriodLabel,
  verificationUrl,
} = await import("../statement-format.js");

describe("corporate identity on the document", () => {
  it("carries the registration number, head office, support email and website", () => {
    expect(ISSUER.rcNumber).toBe("RC: 9753253");
    expect(ISSUER.headOffice).toBe("ENICEHQ, Abuja, Nigeria");
    expect(ISSUER.supportEmail).toBe("info@pulsepay.com.ng");
    expect(ISSUER.website).toBe("https://pulsepay.com.ng");
    expect(ISSUER.fullName).toBe("PulsePay NG");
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
    // UTC+1 and has never observed daylight saving. Read from the shared package,
    // which is where the period rules live now that both clients need them too.
    const fs = await import("node:fs");
    const path = await import("node:path");
    const src = fs.readFileSync(
      path.resolve(__dirname, "../../../../lib/statement-period/src/index.ts"),
      "utf8",
    );
    const fn = src.slice(src.indexOf("export function lagosDayStart"));
    const body = fn.slice(0, fn.indexOf("\n}"));
    expect(body).toContain("Date.UTC(");
    expect(body).not.toMatch(/new Date\(\s*year\s*,/);
  });

  it("is one implementation, not a server copy and a client copy", async () => {
    // statement-format.ts re-exports the shared package rather than declaring its own.
    const fs = await import("node:fs");
    const path = await import("node:path");
    const src = fs.readFileSync(path.resolve(__dirname, "..", "statement-format.ts"), "utf8");
    expect(src).toContain('from "@workspace/statement-period"');
    for (const fn of [
      "export function lagosMonthRange",
      "export function lagosDayStart",
      "export function resolveStatementPeriod",
      "export function statementPeriodLabel",
      "export function shortDate",
    ]) {
      expect(src, `${fn} should live in the shared package only`).not.toContain(fn);
    }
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

  it("fits the date on two lines in its own column, at body size", async () => {
    /*
     * Re-pointed for the 10pt layout.
     *
     * This used to demand the full "13 Aug 2026, 14:32" on ONE line at 7pt, which needed 63pt of
     * column. At 10pt the same string needs 90pt, and there is not 90pt to give — the four money
     * columns and the description have prior claim.
     *
     * So the row timestamp is now the short form and it WRAPS, deliberately: date on the first
     * line, time on the second, which is what a bank statement prints. What has to be true is that
     * each of the two lines fits, because a line that does not fit is clipped rather than wrapped
     * again.
     */
    const PDFDocument = (await import("pdfkit")).default;
    const path = await import("node:path");
    const { COLS } = await import("../statements.js");
    const { fontDir } = await import("../statement-format.js");
    const doc = new PDFDocument({ size: "A4" });
    doc.registerFont("body", path.join(fontDir(), "Inter-Regular.ttf"));
    doc.font("body").fontSize(10);

    const col = COLS.find((c) => c.key === "date")!;
    const box = col.w - 10;
    // "13 Aug 26," and "14:32" — the two pieces the string breaks into.
    for (const piece of ["13 Aug 26,", "14:32"]) {
      const needs = doc.widthOfString(piece);
      expect(box, `"${piece}" needs ${needs.toFixed(1)}pt`).toBeGreaterThanOrEqual(needs);
    }
  });

  it("fits the widest amount in every money column at body size", async () => {
    /*
     * The columns carry no currency symbol — see `columnAmount` — which is exactly what made 10pt
     * affordable. This asserts the four of them against the widest figure a wallet can hold, in the
     * BOLD face the cells are drawn in.
     */
    const PDFDocument = (await import("pdfkit")).default;
    const path = await import("node:path");
    const { COLS } = await import("../statements.js");
    const { fontDir } = await import("../statement-format.js");
    const doc = new PDFDocument({ size: "A4" });
    doc.registerFont("bold", path.join(fontDir(), "Inter-SemiBold.ttf"));
    doc.font("bold").fontSize(10);

    const widest = doc.widthOfString("9,999,999.99");
    for (const key of ["debit", "credit", "balance"]) {
      const col = COLS.find((c) => c.key === key)!;
      expect(col.w - 10, `${key} needs ${widest.toFixed(1)}pt`).toBeGreaterThanOrEqual(widest);
    }
    // Fees are smaller by nature; a four-figure fee is the realistic ceiling.
    const fee = doc.widthOfString("1,234.56");
    const feeCol = COLS.find((c) => c.key === "fee")!;
    expect(feeCol.w - 10, `fee needs ${fee.toFixed(1)}pt`).toBeGreaterThanOrEqual(fee);
  });
});


/**
 * The period a customer asks for.
 *
 * `resolveStatementPeriod` is the single answer to "what range is this statement
 * for?", shared by the email route and the download route. It exists because those
 * two routes used to answer it separately and disagreed: one took a month and
 * enforced no limit, the other took a free range and capped it at 800 days, and
 * neither respected Lagos day boundaries.
 *
 * A fixed `NOW` throughout, because two of the rules — no future start, and the year
 * ceiling on the legacy path — depend on the clock.
 */
describe("resolving the period a customer asked for", () => {
  const NOW = new Date("2026-08-20T12:00:00.000Z");

  const ok = (r: ReturnType<typeof resolveStatementPeriod>) => {
    if (!r.ok) throw new Error(`expected a period, got ${r.code}: ${r.message}`);
    return r;
  };

  describe("a custom range", () => {
    it("runs from the first second of the start day to the last of the end day, in Lagos", () => {
      const r = ok(resolveStatementPeriod({ startDate: "2026-03-15", endDate: "2026-08-20" }, NOW));
      // Midnight Lagos is 23:00 UTC the day before; the close is one ms short of
      // midnight, so consecutive exports cannot double-count a transaction.
      expect(r.from.toISOString()).toBe("2026-03-14T23:00:00.000Z");
      expect(r.to.toISOString()).toBe("2026-08-20T22:59:59.999Z");
      expect(shortDate(r.from)).toBe("15 Mar 2026");
      expect(shortDate(r.to)).toBe("20 Aug 2026");
    });

    it("accepts a single day", () => {
      const r = ok(resolveStatementPeriod({ startDate: "2026-08-20", endDate: "2026-08-20" }, NOW));
      expect(shortDate(r.from)).toBe("20 Aug 2026");
      expect(shortDate(r.to)).toBe("20 Aug 2026");
      expect(r.to.getTime() - r.from.getTime()).toBe(86_400_000 - 1);
    });

    it("lets two adjacent ranges tile a year with no gap and no overlap", () => {
      const h1 = ok(resolveStatementPeriod({ startDate: "2026-01-01", endDate: "2026-06-30" }, NOW));
      const h2 = ok(resolveStatementPeriod({ startDate: "2026-07-01", endDate: "2026-12-31" }, NOW));
      expect(h2.from.getTime() - h1.to.getTime()).toBe(1);
    });

    it("refuses one date without the other", () => {
      for (const input of [{ startDate: "2026-03-15" }, { endDate: "2026-08-20" }]) {
        const r = resolveStatementPeriod(input, NOW);
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.code).toBe("PERIOD_REQUIRED");
      }
    });

    it("refuses anything that is not a real calendar date", () => {
      for (const bad of [
        "2026-02-31", // rolls forward to 3 March if handed to Date
        "2026-13-01",
        "2026-00-10",
        "15/03/2026",
        "March 15 2026",
        "2026-3-5",
        "not-a-date",
      ]) {
        const r = resolveStatementPeriod({ startDate: bad, endDate: "2026-08-20" }, NOW);
        expect(r.ok, `${bad} should be rejected`).toBe(false);
        if (!r.ok) expect(r.code).toBe("INVALID_DATE");
      }
    });

    it("refuses a start after the end", () => {
      const r = resolveStatementPeriod({ startDate: "2026-08-20", endDate: "2026-03-15" }, NOW);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe("RANGE_INVERTED");
    });

    it("refuses a start in the future, which could only ever be empty", () => {
      const r = resolveStatementPeriod({ startDate: "2026-09-01", endDate: "2026-09-30" }, NOW);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe("RANGE_IN_FUTURE");
    });

    it("allows an end in the future, because 'this month so far' is a normal request", () => {
      // The assembler clamps the printed period at generation time, so the document
      // still tells the truth about what it covers.
      const r = ok(resolveStatementPeriod({ startDate: "2026-08-01", endDate: "2026-08-31" }, NOW));
      expect(shortDate(r.from)).toBe("01 Aug 2026");
    });
  });

  describe("the twelve-month cap", () => {
    it("allows a full twelve months to the day", () => {
      const r = ok(resolveStatementPeriod({ startDate: "2025-09-01", endDate: "2026-08-31" }, NOW));
      const days = Math.round((r.to.getTime() - r.from.getTime() + 1) / 86_400_000);
      expect(days).toBe(365);
      expect(days).toBeLessThanOrEqual(MAX_STATEMENT_DAYS);
    });

    it("allows a whole calendar year, including a leap year", () => {
      const leap = ok(resolveStatementPeriod({ startDate: "2024-01-01", endDate: "2024-12-31" }, new Date("2025-01-05T00:00:00Z")));
      expect(Math.round((leap.to.getTime() - leap.from.getTime() + 1) / 86_400_000)).toBe(366);
      // 366 rather than 365 is exactly why the cap is 366: a leap year is expressible.
      expect(MAX_STATEMENT_DAYS).toBe(366);
    });

    it("refuses more than that", () => {
      const r = resolveStatementPeriod({ startDate: "2024-01-01", endDate: "2026-08-20" }, NOW);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.code).toBe("RANGE_TOO_LONG");
        // The message has to tell the customer what to do about it.
        expect(r.message).toContain("12 months");
      }
    });

    it("refuses by one day, not by a fuzzy margin", () => {
      // 367 inclusive days.
      const r = resolveStatementPeriod({ startDate: "2025-08-20", endDate: "2026-08-21" }, NOW);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe("RANGE_TOO_LONG");
    });
  });

  describe("the legacy month/year shape a shipped build still sends", () => {
    it("resolves to the same range as lagosMonthRange", async () => {
      const { lagosMonthRange } = await import("../statement-format.js");
      const r = ok(resolveStatementPeriod({ month: 8, year: 2026 }, NOW));
      const expected = lagosMonthRange(2026, 8);
      expect(r.from.getTime()).toBe(expected.from.getTime());
      expect(r.to.getTime()).toBe(expected.to.getTime());
    });

    it("accepts the strings a JSON body actually carries", () => {
      const r = ok(resolveStatementPeriod({ month: "8", year: "2026" }, NOW));
      expect(shortDate(r.from)).toBe("01 Aug 2026");
    });

    it("keeps the old month and year codes", () => {
      const bad = resolveStatementPeriod({ month: 13, year: 2026 }, NOW);
      expect(bad.ok).toBe(false);
      if (!bad.ok) expect(bad.code).toBe("INVALID_MONTH");

      const future = resolveStatementPeriod({ month: 8, year: 2027 }, NOW);
      expect(future.ok).toBe(false);
      if (!future.ok) expect(future.code).toBe("INVALID_YEAR");
    });

    it("prefers the range when a client sends both", () => {
      // A client mid-migration might send all four. The explicit range wins.
      const r = ok(
        resolveStatementPeriod({ startDate: "2026-03-15", endDate: "2026-03-20", month: 8, year: 2026 }, NOW),
      );
      expect(shortDate(r.from)).toBe("15 Mar 2026");
      expect(shortDate(r.to)).toBe("20 Mar 2026");
    });

    it("asks for a period when given nothing at all", () => {
      const r = resolveStatementPeriod({}, NOW);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe("PERIOD_REQUIRED");
    });
  });
});

describe("naming the period", () => {
  it("calls a whole calendar month by its name", async () => {
    const { lagosMonthRange } = await import("../statement-format.js");
    const { from, to } = lagosMonthRange(2026, 8);
    // What a customer searches their inbox for, and what the old email said.
    expect(statementPeriodLabel(from, to)).toBe("August 2026");
    expect(statementFilename(from, to)).toBe("PulsePay-Statement-2026-08.pdf");
  });

  it("names a custom range by its endpoints", () => {
    const from = lagosDayStart(2026, 3, 15);
    const to = lagosDayEnd(2026, 8, 20);
    expect(statementPeriodLabel(from, to)).toBe("15 Mar 2026 – 20 Aug 2026");
    expect(statementFilename(from, to)).toBe("PulsePay-Statement-2026-03-15-to-2026-08-20.pdf");
  });

  it("names a single day once, not twice", () => {
    const from = lagosDayStart(2026, 8, 20);
    const to = lagosDayEnd(2026, 8, 20);
    expect(statementPeriodLabel(from, to)).toBe("20 Aug 2026");
  });

  it("does not mistake a partial month for the whole month", () => {
    // 1–15 August starts where August does but does not end where it ends.
    const label = statementPeriodLabel(lagosDayStart(2026, 8, 1), lagosDayEnd(2026, 8, 15));
    expect(label).toBe("01 Aug 2026 – 15 Aug 2026");
    expect(label).not.toContain("August 2026");
  });

  it("reports the Lagos calendar date, not the UTC one", () => {
    // 23:30 UTC on the 19th is 00:30 Lagos on the 20th. A statement stamped with the
    // UTC date would be off by a day for anything late in the evening.
    expect(lagosYmd(new Date("2026-08-19T23:30:00.000Z"))).toBe("2026-08-20");
    expect(lagosYmd(lagosDayStart(2026, 8, 20))).toBe("2026-08-20");
    expect(lagosYmd(lagosDayEnd(2026, 8, 20))).toBe("2026-08-20");
  });
});


/**
 * `shortDate` moved from `Intl` to a month table.
 *
 * It had to, so the clients could share it: Hermes on React Native ships a partial
 * `Intl` whose `timeZone` support varies by platform and OS version, and a statement
 * date formatted one way on the server and another on an old Android is a bug you only
 * see on a customer's phone.
 *
 * The output must not have changed, though — it is printed on every row of every
 * statement. These pin all twelve months against what `en-NG` produced, including the
 * one that is not three letters.
 */
describe("dates print exactly as they did before Intl was dropped", () => {
  it("formats all twelve months the way en-NG did", () => {
    const expected = [
      "05 Jan 2026", "05 Feb 2026", "05 Mar 2026", "05 Apr 2026",
      "05 May 2026", "05 Jun 2026", "05 Jul 2026", "05 Aug 2026",
      "05 Sept 2026", "05 Oct 2026", "05 Nov 2026", "05 Dec 2026",
    ];
    for (let m = 1; m <= 12; m++) {
      expect(shortDate(lagosDayStart(2026, m, 5))).toBe(expected[m - 1]);
    }
  });

  it("keeps September abbreviated as Sept, which is what en-NG produced", () => {
    // "Sep" would silently change the date on every September statement.
    expect(shortDate(lagosDayStart(2026, 9, 1))).toContain("Sept");
  });

  it("agrees with Intl for a spread of dates", () => {
    // The comparison the migration actually rests on.
    const intl = (d: Date) =>
      d.toLocaleDateString("en-NG", {
        timeZone: "Africa/Lagos",
        day: "2-digit",
        month: "short",
        year: "numeric",
      });
    const samples = [
      lagosDayStart(2026, 1, 1),
      lagosDayEnd(2026, 2, 28),
      lagosDayEnd(2028, 2, 29),
      lagosDayStart(2026, 9, 30),
      lagosDayEnd(2026, 12, 31),
      new Date("2026-08-19T23:30:00.000Z"), // 00:30 Lagos on the 20th
    ];
    for (const s of samples) {
      expect(shortDate(s)).toBe(intl(s));
    }
  });

  it("still returns a dash for a missing date", () => {
    expect(shortDate(null)).toBe("—");
    expect(shortDate(undefined)).toBe("—");
  });
});

/**
 * The shortcuts a customer taps instead of typing two dates.
 *
 * Shared with both clients, so they are tested here once rather than twice in two
 * different test frameworks. The important properties are that every shortcut lands
 * inside the server's own limit — a preset the server would reject is a button that
 * cannot work — and that the month arithmetic clamps instead of rolling over.
 */
describe("quick-select shortcuts", () => {
  const TODAY = { year: 2026, month: 8, day: 20 };

  it("offers the five the product asked for, in order", async () => {
    const { STATEMENT_PRESETS } = await import("@workspace/statement-period");
    expect(STATEMENT_PRESETS.map((p) => p.id)).toEqual([
      "last_30_days",
      "last_3_months",
      "last_6_months",
      "ytd",
      "custom",
    ]);
    expect(STATEMENT_PRESETS.map((p) => p.label)).toEqual([
      "Last 30 days",
      "Last 3 months",
      "Last 6 months",
      "Year to date",
      "Custom range",
    ]);
  });

  it("counts today as one of the last 30 days", async () => {
    const { presetRange } = await import("@workspace/statement-period");
    const r = presetRange("last_30_days", TODAY)!;
    expect(r).toEqual({ startDate: "2026-07-22", endDate: "2026-08-20" });
    // 30 rows on a calendar, not 31.
    const period = resolveStatementPeriod(r, new Date("2026-08-20T12:00:00Z"));
    expect(period.ok && Math.round((period.to.getTime() - period.from.getTime() + 1) / 86_400_000)).toBe(30);
  });

  it("goes back whole months for the month-based shortcuts", async () => {
    const { presetRange } = await import("@workspace/statement-period");
    expect(presetRange("last_3_months", TODAY)).toEqual({ startDate: "2026-05-20", endDate: "2026-08-20" });
    expect(presetRange("last_6_months", TODAY)).toEqual({ startDate: "2026-02-20", endDate: "2026-08-20" });
  });

  it("crosses the year boundary correctly", async () => {
    const { presetRange } = await import("@workspace/statement-period");
    expect(presetRange("last_6_months", { year: 2026, month: 2, day: 10 })).toEqual({
      startDate: "2025-08-10",
      endDate: "2026-02-10",
    });
    expect(presetRange("last_3_months", { year: 2026, month: 1, day: 5 })).toEqual({
      startDate: "2025-10-05",
      endDate: "2026-01-05",
    });
  });

  it("clamps to a real day instead of rolling into the next month", async () => {
    const { presetRange } = await import("@workspace/statement-period");
    // 31 May less 3 months is 28 February, not 3 March.
    expect(presetRange("last_3_months", { year: 2026, month: 5, day: 31 })!.startDate).toBe("2026-02-28");
    // And 29 February in a leap year.
    expect(presetRange("last_3_months", { year: 2028, month: 5, day: 31 })!.startDate).toBe("2028-02-29");
  });

  it("starts the year-to-date range on 1 January", async () => {
    const { presetRange } = await import("@workspace/statement-period");
    expect(presetRange("ytd", TODAY)).toEqual({ startDate: "2026-01-01", endDate: "2026-08-20" });
  });

  it("returns nothing for a custom range, which is the absence of a shortcut", async () => {
    const { presetRange } = await import("@workspace/statement-period");
    expect(presetRange("custom", TODAY)).toBeNull();
  });

  it("never produces a range the server would reject", async () => {
    const { STATEMENT_PRESETS, presetRange } = await import("@workspace/statement-period");
    // Including 31 December of a leap year, which is the widest year-to-date there is.
    const days = [
      { year: 2026, month: 8, day: 20 },
      { year: 2024, month: 12, day: 31 },
      { year: 2026, month: 1, day: 1 },
      { year: 2028, month: 2, day: 29 },
      { year: 2026, month: 3, day: 31 },
    ];
    for (const today of days) {
      const now = new Date(`${today.year}-${String(today.month).padStart(2, "0")}-${String(today.day).padStart(2, "0")}T23:00:00Z`);
      for (const preset of STATEMENT_PRESETS) {
        const range = presetRange(preset.id, today);
        if (!range) continue;
        const r = resolveStatementPeriod(range, now);
        expect(r.ok, `${preset.id} on ${JSON.stringify(today)} was rejected: ${r.ok ? "" : r.code}`).toBe(true);
      }
    }
  });
});

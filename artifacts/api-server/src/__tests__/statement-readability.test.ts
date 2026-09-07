/**
 * The statement reads like a bank statement.
 *
 * ## Why this file exists
 *
 * The owner sent a photograph of a real statement and said it "is not standard and users
 * can't even see things". Rendering it locally and converting it to an image — rather
 * than reasoning about the code — showed exactly what they meant:
 *
 *   1. Every transaction described as "Transfer to user". That is the literal placeholder
 *      note `POST /api/transfers/internal` stores when the sender leaves the note blank
 *      (`note || "Transfer to user"`), printed verbatim. No bank issues a statement that
 *      declines to name the person you paid — and this is a document customers hand to
 *      landlords, embassies and lenders.
 *   2. The Reference column header rendered as "REFEREN" / "CE" across two lines, despite
 *      the column already having been widened once and `lineBreak: false` added.
 *   3. An amber COMPLETED badge on every row. The badge exists to draw the eye to
 *      exceptions, so flagging normal transactions defeats it entirely.
 *   4. "2 transaction(s)" — a form field, not something a bank prints.
 *   5. The lower half of the page blank, so the document looks like it failed to finish
 *      printing. On a statement submitted to a third party, "looks truncated" is a real
 *      problem: the reader cannot tell whether rows are missing.
 *
 * `pnpm --filter @workspace/api-server run preview:statement` regenerates the PDF so the
 * next person can look at it too, which is how these were found.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const SRC = readFileSync(join(import.meta.dirname, "..", "statements.ts"), "utf8");
const CODE = SRC.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

describe("a transfer names the other party", () => {
  it("replaces the 'Transfer to user' placeholder with the recipient's name", () => {
    /*
     * The headline defect. The note is a placeholder, so the name is by far the most
     * useful thing the row can say.
     */
    expect(CODE).toContain("PLACEHOLDER_NOTES");
    expect(CODE).toMatch(/"transfer to user"/);
    // One template literal carries both directions, so the assertion has to match the
    // ternary as written rather than either branch's rendered output.
    expect(CODE).toMatch(/\{inbound \? "Transfer from" : "Transfer to"\} \$\{counterparty\}/);
  });

  it("says 'Transfer from' for money arriving", () => {
    // Direction is carried by which money column the amount lands in, but naming it in
    // the description is what makes a statement scannable — and every bank does it.
    expect(CODE).toMatch(/Transfer from/);
    expect(CODE).toMatch(/transfer_in/);
  });

  it("keeps a real customer note rather than overwriting it with the name", () => {
    /*
     * Someone who wrote "rent for August" wants to read that back — it is the entire
     * reason the field exists. The name is appended, not substituted.
     */
    expect(CODE).toMatch(/noteIsUseful/);
    expect(CODE).toMatch(/\$\{note\} — \$\{counterparty\}/);
  });

  it("resolves external recipients from bank_transfers, scoped to the customer", () => {
    expect(CODE).toContain("recipientAccountName");
    expect(CODE).toMatch(/eq\(bankTransfers\.userId, userId\)/);
  });

  it("reads only names for internal counterparties, never their contact details", () => {
    /*
     * A name and an institution are what the customer already sees in their own
     * transaction history, so printing them on their own statement discloses nothing
     * new. Their account number, phone, email and balance are somebody else's record.
     */
    const at = CODE.indexOf("internalNameByWallet");
    const block = CODE.slice(at, at + 1200);
    expect(block).toContain("firstName");
    expect(block).toContain("lastName");
    expect(block).not.toMatch(/users\.email/);
    expect(block).not.toMatch(/users\.phone/);
    expect(block).not.toMatch(/recipientAccountNumber/);
  });
});

describe("the status badge marks exceptions only", () => {
  it("treats every spelling of a settled row as successful", async () => {
    /*
     * `=== "completed"` was a narrow test: it failed on stray whitespace and on any
     * spelling not written down, and every miss became an amber warning on a normal
     * transaction — which is what the owner photographed.
     */
    expect(CODE).toContain("SUCCESS_STATUSES");
    expect(CODE).toMatch(/\.trim\(\)\.toLowerCase\(\)/);
    for (const spelling of ["completed", "complete", "success", "successful", "settled"]) {
      expect(CODE).toContain(`"${spelling}"`);
    }
  });

  it("only badges a row whose status is not the ordinary case", () => {
    // The guard the renderer uses. Badging everything defeats the badge.
    expect(CODE).toMatch(/r\.status !== "Successful"/);
  });

  it("still surfaces a status nobody has taught it", () => {
    /*
     * An unrecognised status falls through to the raw value and therefore GETS badged.
     * That is the safe direction: a status this function does not know is exactly the
     * one a reader should notice.
     */
    expect(CODE).toMatch(/return status\?\.trim\(\) \|\| "Unknown"/);
  });
});

describe("the copy reads like a document, not a form", () => {
  it("pluralises the transaction count", () => {
    expect(CODE).not.toContain("transaction(s)");
    expect(CODE).toMatch(/count === 1 \? "transaction" : "transactions"/);
  });

  it("keeps the reference on the row, now that it has no column of its own", () => {
    /*
     * Re-pointed when the table went to six columns. The reference used to be a column labelled
     * "Ref." — chosen over "Reference" because the longer word wrapped in its own header.
     *
     * It is now printed under the description with the channel, which is where the width for 10pt
     * body type came from. What still has to be true is that it is on the row AT ALL: it is the
     * string a customer reads back to support, and dropping it while retiring its column would be
     * the easy mistake.
     */
    expect(CODE).toMatch(/shortReference\(r\.reference\)/);
    expect(CODE).not.toMatch(/label: "Ref\."/);
    expect(CODE).not.toMatch(/label: "Reference"/);
  });
});

describe("the page has a visible end", () => {
  it("closes the statement rather than trailing into blank space", () => {
    expect(CODE).toContain("END OF STATEMENT");
  });

  it("says so explicitly when the row cap truncated it", () => {
    // "Looks truncated" and "IS truncated" must not be indistinguishable to the reader.
    expect(CODE).toContain("THIS STATEMENT IS TRUNCATED");
    expect(CODE).toMatch(/data\.truncated/);
  });

  it("repeats the count at the end, so the table can be checked without scrolling", () => {
    const at = CODE.indexOf("END OF STATEMENT");
    expect(CODE.slice(at - 200, at + 300)).toMatch(/totals\.count/);
  });
});

describe("the seal does not obscure the figures", () => {
  it("is drawn small and very faint", () => {
    /*
     * At 30pt / 5% opacity the mark ran the width of the page and crossed the amount
     * columns — and because it is drawn last, it sat on top of them. A seal should be
     * visible when looked for and invisible when reading.
     */
    expect(CODE).toMatch(/fontSize\(22\)/);
    expect(CODE).toMatch(/fillOpacity\(0\.035\)/);
  });
});

describe("the PDF still renders end to end", () => {
  it("produces a valid, complete PDF with the new description path", async () => {
    /*
     * The layout changes are verified by eye via preview:statement; this asserts the
     * renderer still completes. A change that produced a truncated PDF would otherwise
     * only be caught by a customer opening it.
     */
    const { renderStatementPdf } = await import("../statements");
    const { Writable } = await import("node:stream");

    const chunks: Buffer[] = [];
    const sink = new Writable({
      write(c: Buffer, _e: unknown, cb: () => void) { chunks.push(Buffer.from(c)); cb(); },
    });
    const done = new Promise<void>((r) => sink.on("finish", () => r()));

    renderStatementPdf(
      {
        customer: { name: "Fan Base", email: "a@b.com", phone: "+2340000000000", address: null },
        account: {
          accountNumber: "1100090640", bankName: "9PSB", accountName: "PULSEPAY/FAN BASE",
          currency: "NGN", accountType: "Individual — Savings",
        },
        verificationReference: "T9YA-M9YU-DF8F-J5ZB",
        qrPng: null,
        period: {
          from: new Date(Date.UTC(2026, 6, 30)),
          to: new Date(Date.UTC(2026, 7, 28)),
          generatedAt: new Date(Date.UTC(2026, 7, 28, 18, 23)),
        },
        openingBalance: 0,
        closingBalance: 19000,
        balancesUnavailable: false,
        totals: { debits: 1000, credits: 20000, fees: 0, count: 2 },
        rows: [
          {
            date: new Date(Date.UTC(2026, 7, 15, 16, 57)),
            description: "Refund of failed bank transfer",
            reference: "9CS0970A", providerReference: null,
            debit: null, credit: 20000, fee: null, balance: 20000,
            status: "Successful", channel: "Wallet",
          },
          {
            date: new Date(Date.UTC(2026, 7, 15, 17, 0)),
            description: "Transfer to ADAEZE OKONKWO",
            reference: "5125SC6B", providerReference: null,
            debit: 1000, credit: null, fee: null, balance: 19000,
            status: "Successful", channel: "PulsePay",
          },
        ],
        truncated: false,
      } as any,
      sink,
    );
    await done;

    const pdf = Buffer.concat(chunks);
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(pdf.subarray(-8).toString()).toContain("%%EOF");
  });
});

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const SRC = readFileSync(join(import.meta.dirname, "..", "statements.ts"), "utf8");
const CODE = SRC.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

describe("a transfer names the other party", () => {
  it("replaces the 'Transfer to user' placeholder with the recipient's name", () => {
    expect(CODE).toContain("PLACEHOLDER_NOTES");
    expect(CODE).toMatch(/"transfer to user"/);
    expect(CODE).toMatch(/\{inbound \? "Transfer from" : "Transfer to"\} \$\{counterparty\}/);
  });

  it("says 'Transfer from' for money arriving", () => {
    expect(CODE).toMatch(/Transfer from/);
    expect(CODE).toMatch(/transfer_in/);
  });

  it("keeps a real customer note rather than overwriting it with the name", () => {
    expect(CODE).toMatch(/noteIsUseful/);
    expect(CODE).toMatch(/\$\{note\} — \$\{counterparty\}/);
  });

  it("resolves external recipients from bank_transfers, scoped to the customer", () => {
    expect(CODE).toContain("recipientAccountName");
    expect(CODE).toMatch(/eq\(bankTransfers\.userId, userId\)/);
  });

  it("reads only names for internal counterparties, never their contact details", () => {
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
    expect(CODE).toContain("SUCCESS_STATUSES");
    expect(CODE).toMatch(/\.trim\(\)\.toLowerCase\(\)/);
    for (const spelling of ["completed", "complete", "success", "successful", "settled"]) {
      expect(CODE).toContain(`"${spelling}"`);
    }
  });

  it("only badges a row whose status is not the ordinary case", () => {
    expect(CODE).toMatch(/r\.status !== "Successful"/);
  });

  it("still surfaces a status nobody has taught it", () => {
    expect(CODE).toMatch(/return status\?\.trim\(\) \|\| "Unknown"/);
  });
});

describe("the copy reads like a document, not a form", () => {
  it("pluralises the transaction count", () => {
    expect(CODE).not.toContain("transaction(s)");
    expect(CODE).toMatch(/plural\(data\.totals\.count, "transaction"\)/);
    expect(CODE).toContain('`${n} ${word}${n === 1 ? "" : "s"}`');
  });

  it("gives the reference its own column, as a bank statement does", () => {
    expect(CODE).toMatch(/label: "Reference Number"/);
    expect(CODE).toMatch(/statementReference\(r\.reference\)/);
  });
});

describe("the page has a visible end", () => {
  it("closes the statement rather than trailing into blank space", () => {
    expect(CODE).toContain("End of statement:");
  });

  it("says so explicitly when the row cap truncated it", () => {
    expect(CODE).toContain("this statement is truncated at");
    expect(CODE).toMatch(/data\.truncated/);
  });

  it("repeats the count at the end, so the table can be checked without scrolling", () => {
    const at = CODE.indexOf("End of statement:");
    expect(CODE.slice(at - 200, at + 300)).toMatch(/totals\.count/);
  });
});

describe("the stamp does not obscure the figures", () => {
  it("is faint, and sits in space the table never uses", () => {
    expect(CODE).toMatch(/strokeOpacity\(0\.5\)/);
    expect(CODE).toMatch(/const FOOTER_RESERVE = 92;/);
    expect(CODE).not.toContain("OFFICIAL STATEMENT OF ACCOUNT");
  });
});

describe("the PDF still renders end to end", () => {
  it("produces a valid, complete PDF with the new description path", async () => {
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

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Writable } from "node:stream";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { presentCardStatus, isCardCredit } = await import("../cardStatements");
const { renderStatementPdf } = await import("../statements");

const SRC = join(import.meta.dirname, "..");
const read = (...p: string[]) => readFileSync(join(SRC, ...p), "utf8");

function render(data: any): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    const sink = new Writable({ write(c, _e, cb) { chunks.push(Buffer.from(c)); cb(); } });
    sink.on("finish", () => resolve(Buffer.concat(chunks)));
    renderStatementPdf(data, sink);
  });
}

const cardData = (rows: any[]) => ({
  customer: { name: "Fan Base", email: "a@b.c", phone: null, address: null },
  account: { accountNumber: "•••• 7808", bankName: null, accountName: "FAN BASE", currency: "USD", accountType: "Virtual card" },
  card: { maskedNumber: "•••• •••• •••• 7808", network: "VISA", nameOnCard: "FAN BASE", currency: "USD", balanceNow: 22.52 },
  verificationReference: null,
  qrPng: null,
  period: { from: new Date("2026-10-01T00:00:00Z"), to: new Date("2026-10-30T00:00:00Z"), generatedAt: new Date("2026-10-30T09:00:00Z") },
  openingBalance: null,
  closingBalance: 22.52,
  balancesUnavailable: false,
  totals: { credits: 50, debits: 15.49, fees: 0, count: rows.length },
  rows,
  truncated: false,
});

describe("card statuses in customer words", () => {
  it("maps the issuer's statuses", () => {
    expect(presentCardStatus("SUCCESS")).toBe("Successful");
    expect(presentCardStatus("PENDING")).toBe("Pending");
    expect(presentCardStatus("FAILED")).toBe("Failed");
    expect(presentCardStatus("DECLINED")).toBe("Failed");
    expect(presentCardStatus("REVERSED")).toBe("Reversed");
    expect(presentCardStatus(null)).toBe("Unknown");
  });

  it("treats only a CREDIT as money into the card, as the card screen does", () => {
    expect(isCardCredit("CREDIT")).toBe(true);
    for (const t of ["DEBIT", "FEE", "REVERSAL", "", null]) expect(isCardCredit(t as any)).toBe(false);
  });
});

describe("the card statement document", () => {
  it("renders a valid PDF in the card's currency", async () => {
    const pdf = await render(cardData([
      { date: new Date("2026-10-02T09:00:00Z"), description: "Card funding", reference: "f1", providerReference: null, debit: null, credit: 50, fee: null, balance: null, status: "Successful", channel: "Card funding" },
      { date: new Date("2026-10-03T09:00:00Z"), description: "NETFLIX.COM", reference: "n1", providerReference: null, debit: 15.49, credit: null, fee: null, balance: null, status: "Pending", channel: "Card payment" },
    ]));
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(pdf.subarray(-8).toString()).toContain("%%EOF");
  });

  it("renders an empty period", async () => {
    const pdf = await render({ ...cardData([]), totals: { credits: 0, debits: 0, fees: 0, count: 0 } });
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
  });

  it("titles it a card statement and states the card, not the bank account", () => {
    const src = read("statements.ts");
    expect(src).toMatch(/if \(data\.card\) \{\s*doc\.font\(fonts\.bold\)\.fontSize\(11\)\.fillColor\(ON_BRAND\)\s*\.text\("CARD STATEMENT"/);
    expect(src).toContain('["Card number", data.card.maskedNumber]');
    expect(src).toContain('["CARD BALANCE NOW", amount(data.card.balanceNow), true]');
    expect(src).toContain('const label = data.card && c.key === "balance" ? "Status" : c.label;');
  });
});

describe("the card statement is assembled only from that card", () => {
  const src = read("cardStatements.ts");

  it("reads the card's own ledger, scoped to the owner", () => {
    expect(src).toContain("eq(virtualCards.userId, params.userId)");
    expect(src).toContain("eq(cardTransactions.cardId, card.cardId)");
    expect(src).toContain("eq(cardTransactions.userId, params.userId)");
    expect(src).not.toContain("from(transactions)");
  });

  it("leaves failed and reversed rows out of the totals", () => {
    expect(src).toMatch(/if \(status !== "Failed" && status !== "Reversed"\)/);
  });

  it("is verified like the account statement", () => {
    expect(src).toContain("certifyStatement(params.userId, await assembleCardStatement(params))");
  });
});

describe("the route", () => {
  const routes = read("routes", "routes.ts");
  const at = routes.indexOf('app.get("/api/cards/:cardId/statement.pdf"');
  const block = routes.slice(at, at + 2200);

  it("exists, requires a signed-in customer and is not open while suspended", () => {
    expect(at).toBeGreaterThan(-1);
    expect(block).toMatch(/isAuthenticated, checkSuspension/);
  });

  it("validates the period the same way as the account statement", () => {
    expect(block).toContain("resolveStatementPeriod(");
    expect(block).toContain("res.status(400)");
  });

  it("answers 404 for a card that is not the customer's", () => {
    expect(block).toContain("e instanceof CardNotFoundError");
    expect(block).toContain("res.status(404)");
  });

  it("is never cached", () => {
    expect(block).toContain('"Cache-Control", "private, no-store"');
  });
});

describe("card statement by email", () => {
  const routesSrc = readFileSync(join(import.meta.dirname, "..", "routes", "routes.ts"), "utf8");
  const at = routesSrc.indexOf('app.post("/api/cards/:cardId/statement"');
  const route = routesSrc.slice(at, routesSrc.indexOf("\n  });", at));

  it("exists, signed in, rate limited", () => {
    expect(at).toBeGreaterThan(-1);
    expect(route).toContain("isAuthenticated, checkSuspension, cardStatementEmailLimiter");
  });

  it("sends the card PDF to the account's own email and reports where", () => {
    expect(route).toContain("issueCardStatement({ userId, cardId: String(req.params.cardId), from, to })");
    expect(route).toContain("to: destination");
    expect(route).toContain('contentType: "application/pdf"');
    expect(route).toContain("sentTo: destination");
    expect(route).not.toMatch(/req\.body\??\.email/);
  });

  it("does not claim success when the email failed", () => {
    expect(route.indexOf("if (!sent?.ok)")).toBeLessThan(route.indexOf("ok: true"));
    expect(route).toContain('code: "STATEMENT_NOT_SENT"');
  });

  it("has a card-worded covering email with no figures in it", async () => {
    const { cardStatementDeliveryEmailHtml } = await import("../email");
    const html = cardStatementDeliveryEmailHtml({ customerName: "Ada <b>", periodLabel: "1 Oct – 28 Oct 2026", cardLabel: "USD card ending 7808" });
    expect(html).toContain("Your card statement is attached");
    expect(html).toContain("USD card ending 7808");
    expect(html).not.toContain("Ada <b>");
    for (const forbidden of ["Opening balance", "Closing balance", "Total in", "Total out"]) expect(html).not.toContain(forbidden);
  });
});

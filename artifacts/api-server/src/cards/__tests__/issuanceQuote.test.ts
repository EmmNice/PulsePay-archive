import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const REPO = path.resolve(__dirname, "..", "..", "..", "..", "..");

function read(rel: string): string {
  return fs.readFileSync(path.join(REPO, rel), "utf8").replace(/\r\n/g, "\n");
}

function codeOnly(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const ROUTES = codeOnly(read("artifacts/api-server/src/routes/routes.ts"));
const ISSUANCE = codeOnly(read("artifacts/api-server/src/cards/issuance.ts"));
const WEB = codeOnly(read("artifacts/pulsepay-web/src/pages/VirtualCards.tsx"));
const MOBILE = codeOnly(read("artifacts/pulsepay-mobile/app/create-card.tsx"));

const CREATE = ROUTES.slice(
  ROUTES.indexOf('app.post("/api/cards/create"'),
  ROUTES.indexOf('app.get("/api/cards/:cardId/transactions"') > 0
    ? ROUTES.indexOf('app.get("/api/cards/:cardId/transactions"')
    : ROUTES.indexOf('app.post("/api/cards/create"') + 20000,
);

describe("the quote endpoint", () => {
  it("exists and is authenticated", () => {
    expect(ROUTES).toContain('app.get("/api/cards/issuance-quote", isAuthenticated');
  });

  it("delegates to cardFees rather than doing its own arithmetic", () => {
    const handler = ROUTES.slice(
      ROUTES.indexOf('app.get("/api/cards/issuance-quote"'),
      ROUTES.indexOf('app.get("/api/cards/fx"'),
    );
    expect(handler).not.toBe("");
    expect(handler).toContain("cardFees.issuanceQuote(db, currency)");
    expect(handler).not.toMatch(/fx_base_rate/);
    expect(handler).not.toMatch(/\*\s*rate|rate\s*\*/);
  });

  it("normalises the currency the same way the create handler does", () => {
    const handler = ROUTES.slice(
      ROUTES.indexOf('app.get("/api/cards/issuance-quote"'),
      ROUTES.indexOf('app.get("/api/cards/fx"'),
    );
    expect(handler).toContain('raw === "NGN" ? "NGN" : "USD"');
  });
});

describe("the create handler", () => {
  it("was located", () => {
    expect(CREATE).not.toBe("");
    expect(CREATE.length).toBeGreaterThan(500);
  });

  it("quotes ONCE and uses that figure for the charge", () => {
    expect(CREATE).toContain("cardFees.issuanceQuote(db, normalizedCurrency)");
    expect(CREATE).toContain("const issuanceFee = issuance.amountNgn");
    expect(CREATE).not.toContain("cardFees.issuanceFeeNgn(db, normalizedCurrency)");
  });

  it("checks the displayed price before taking any money", () => {
    const guardIdx = CREATE.indexOf("issuancePriceAgrees");
    const debitIdx = CREATE.indexOf("wallets.balance} - ");
    expect(guardIdx).toBeGreaterThan(-1);
    expect(debitIdx).toBeGreaterThan(-1);
    expect(guardIdx).toBeLessThan(debitIdx);
  });

  it("refuses with a distinct code and hands back the fresh quote", () => {
    expect(CREATE).toContain('code: "CARD_PRICE_CHANGED"');
    expect(CREATE).toMatch(/CARD_PRICE_CHANGED[\s\S]{0,300}quote: issuance/);
  });

  it("keeps the check OPTIONAL, so older clients still work", () => {
    expect(CREATE).toContain("req.body?.expectedNgn === undefined ? null");
    expect(CREATE).toMatch(/expectedNgn !== null &&/);
  });

  it("snapshots the rate on the issuance ledger row", () => {
    expect(ISSUANCE).toContain("source_amount_ngn");
    expect(ISSUANCE).toContain("const baseRate = quote.baseRate == null ? null : Number(quote.baseRate)");
    expect(ISSUANCE).toContain("baseRate?.toFixed(4) ?? null");
  });

  it("writes no rate at all for an NGN card", () => {
    expect(ISSUANCE).toContain("quote.baseRate == null ? null");
    expect(ISSUANCE).toContain('baseRate === null ? null : "0.000000"');
    expect(ISSUANCE).toContain('baseRate === null ? null : "0.00"');
  });

  it("records the zero markup explicitly rather than omitting it", () => {
    expect(CREATE).toContain('fxMarkupRate: "0.000000"');
    expect(CREATE).toContain('fxSpreadNgn: "0.00"');
  });
});

describe("both clients quote, display and re-check", () => {
  const clients: ReadonlyArray<{ name: string; src: string }> = [
    { name: "web", src: WEB },
    { name: "mobile", src: MOBILE },
  ];

  it.each(clients)("$name fetches the quote separately from the cached price list", ({ src }) => {
    expect(src).toContain("/api/cards/issuance-quote");
    expect(src).toMatch(/staleTime: 0/);
  });

  it.each(clients)("$name re-fetches on an interval, so the figure cannot go stale on screen", ({ src }) => {
    expect(src).toMatch(/refetchInterval: 60_000/);
  });

  it.each(clients)("$name keys the quote on the selected currency", ({ src }) => {
    expect(src).toMatch(/issuance-quote['"`,\s\]]*,\s*(newCurrency|currency)/);
  });

  it.each(clients)("$name sends back the figure it displayed", ({ src }) => {
    expect(src).toMatch(/expectedNgn:\s*(issuanceQuote|quote)!?\.amountNgn/);
  });

  it.each(clients)("$name handles CARD_PRICE_CHANGED distinctly from a generic failure", ({ src }) => {
    expect(src).toContain("CARD_PRICE_CHANGED");
    expect(src).toMatch(/invalidateQueries\(\{ queryKey: \[['"]\/?api\/cards\/issuance-quote['"]\]|invalidateQueries\(\{ queryKey: \['cards-issuance-quote'\]/);
  });

  it.each(clients)("$name shows the naira amount and the rate before confirming", ({ src }) => {
    expect(src).toMatch(/text-issuance-ngn/);
    expect(src).toMatch(/text-issuance-rate/);
  });

  it("web names the naira figure on the paying action", () => {
    expect(WEB).toContain("Confirm & Pay ₦${issuanceQuote.amountNgn");
  });

  it("mobile names the naira figure on the paying action", () => {
    expect(MOBILE).toContain("amount={priceRows().amountNgn}");
    expect(MOBILE).toContain("currency === 'USD' && quote ? quote.amountNgn");
    expect(MOBILE).toContain("label: 'Issuance fee', value: priced");
  });

  it("both still fall back to the dollar price when the quote has not loaded", () => {
    expect(WEB).toContain("Confirm & Pay ${issuancePriced}");
    expect(MOBILE).toContain("(issuance?.amountNgn ?? 0)");
  });

  it("mobile does not silently contradict the comment that removed the naira figure", () => {
    const raw = read("artifacts/pulsepay-mobile/app/create-card.tsx");
    expect(raw).not.toContain("A USD card is priced in dollars, full stop.");
    expect(raw).toContain("It has its own row below");
  });

  it("neither client computes the naira from a rate itself", () => {
    for (const { name, src } of clients) {
      expect(src, `${name} must not multiply by a rate`).not.toMatch(
        /amountUsd\s*\*\s*\w*[Rr]ate|baseRate\s*\*\s*/,
      );
    }
  });
});

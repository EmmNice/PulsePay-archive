import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const SRC = path.resolve(__dirname, "..");
const read = (...p: string[]) => fs.readFileSync(path.join(SRC, ...p), "utf8");

const codeOnly = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");

const ADAPTER = codeOnly(read("card_provider_adapter.ts"));
const SWERV = codeOnly(read("payment", "adapters", "SwervAdapter.ts"));
const ROUTES = codeOnly(read("routes", "routes.ts"));
const WITHDRAWAL = codeOnly(read("cards", "withdrawal.ts"));
const FX = codeOnly(read("cards", "fx.ts"));

describe("the wire amount is converted using the CARD's currency", () => {
  it("no longer hardcodes USD in the Swerv fund or withdraw calls", () => {
    expect(SWERV).not.toMatch(/toWireAmount\([^)]*,\s*"USD"\s*\)/);
  });

  it("passes the currency through to the wire conversion", () => {
    expect(SWERV).toMatch(/toWireAmount\(amount,\s*currency\)/);
  });

  it("routes funding to the issuer that holds the card, in the card's own currency", () => {
    expect(ADAPTER).toMatch(
      /getCardProvider\(params\.currency,\s*params\.issuedBy\)\.fundVirtualCard\(\s*params\.cardId,\s*params\.amount,\s*params\.currency/,
    );
  });
});

describe("naira funding reaches the provider", () => {
  it("has no local no-op funding function left", () => {
    expect(ADAPTER).not.toMatch(/function fundCardNgn/);
  });

  it("funds both currencies through one call site", () => {
    const calls = ROUTES.match(/cardAdapter\.fundCardAtIssuer\(/g) ?? [];
    expect(calls).toHaveLength(1);
  });

  it("derives the currency from the card row, never from the request body", () => {
    const decl = ROUTES.match(/const cardCurrency:[^\n]*\n[^\n]*/)?.[0] ?? "";
    expect(decl).toMatch(/card\.currency/);
    expect(decl).not.toMatch(/req\.body/);
  });
});

describe("naira withdrawal reaches the provider", () => {
  it("no longer fabricates a settlement for a non-USD card", () => {
    expect(ADAPTER).not.toMatch(/currency\s*!==\s*"USD"[\s\S]{0,200}settlement:\s*"CONFIRMED"/);
  });

  it("calls the issuer with the card's currency", () => {
    expect(ADAPTER).toMatch(/withdrawFromVirtualCard\(params\.cardId,\s*params\.amount,\s*currency\)/);
  });
});

describe("the conversion cannot be applied to the wrong currency", () => {
  it("gives naira a one-to-one quote rather than an FX conversion", () => {
    expect(FX).toMatch(/export function passThroughNgnQuote/);
    expect(FX).toMatch(/effectiveRate:\s*1/);
  });

  it("charges no FX spread on a naira funding", () => {
    const quote = FX.slice(FX.indexOf("export function passThroughNgnQuote"));
    expect(quote.slice(0, 400)).toMatch(/fxSpreadNgn:\s*0/);
  });

  it("selects the quote on the card's currency", () => {
    expect(ROUTES).toMatch(
      /cardCurrency === "NGN"\s*\?\s*cardFx\.passThroughNgnQuote\(requestedNgn\)\s*:\s*cardFx\.quoteNgnToUsd\(fxConfig,\s*requestedNgn\)/,
    );
  });

  it("keeps the FX limit gate on the USD path only", () => {
    const handler = ROUTES.indexOf('app.post("/api/cards/:cardId/fund"');
    expect(handler).toBeGreaterThan(-1);
    const gate = ROUTES.indexOf("cardFx.checkFundingLimits(", handler);
    expect(gate, "the fund handler does not check funding limits at all").toBeGreaterThan(-1);
    const before = ROUTES.slice(Math.max(0, gate - 400), gate);
    expect(before).toMatch(/cardCurrency === "USD"/);
  });

  it("writes the card ledger row in the card's own currency", () => {
    expect(ROUTES).toMatch(/currency:\s*cardCurrency/);
  });

  it("withdraws naira without crossing a rate", () => {
    expect(WITHDRAWAL).toMatch(/nonCrossingQuote\(amount,\s*fxConfig\.baseRate\)/);
  });
});

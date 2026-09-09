/**
 * NGN and USD card money must not cross-contaminate.
 *
 * ## The two defects this pins
 *
 * 1. **A naira card funded by a dollar code path.** `fundCardNgn` returned the amount it was
 *    given and called no provider, so a naira card's balance was local arithmetic. Meanwhile
 *    `fundVirtualCard` hardcoded `toWireAmount(amount, "USD")`, so the only funding call that
 *    DID reach the issuer applied a dollar unit rule to whatever it was handed.
 *
 * 2. **A naira withdrawal that fabricated its own settlement.** `withdrawFromCard` returned
 *    `{ settlement: "CONFIRMED" }` for any non-USD card without contacting anyone.
 *
 * PROVIDER VERIFIED 2026-09-09 on a fresh sandbox NGN/Verve card: `POST /cards/{id}/fund` and
 * `POST /cards/{id}/withdraw` both work for naira, in MAJOR units, on the same endpoints as
 * dollars. So there was never a provider reason for either shortcut.
 *
 * These are source-level assertions because the property is structural — "no code path applies
 * one currency's rules to the other card" is a statement about which arguments reach which
 * function, and a runtime test with a stubbed provider would pass while the wrong literal sat
 * two layers down.
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const SRC = path.resolve(__dirname, "..");
const read = (...p: string[]) => fs.readFileSync(path.join(SRC, ...p), "utf8");

/** Comments describe the rule; only code can break it. */
const codeOnly = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");

const ADAPTER = codeOnly(read("card_provider_adapter.ts"));
const SWERV = codeOnly(read("payment", "adapters", "SwervAdapter.ts"));
const ROUTES = codeOnly(read("routes", "routes.ts"));
const WITHDRAWAL = codeOnly(read("cards", "withdrawal.ts"));
const FX = codeOnly(read("cards", "fx.ts"));

describe("the wire amount is converted using the CARD's currency", () => {
  it("no longer hardcodes USD in the Swerv fund or withdraw calls", () => {
    /*
     * The exact expression that made this a latent hundred-fold error. It was survivable only
     * because `SWERV_AMOUNT_UNIT` is `major` on this account, which makes `toWireAmount` the
     * identity — so nothing failed, and nothing would have failed until somebody set the unit
     * to `minor`, at which point every naira funding would be wrong by 100.
     */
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
    /*
     * `fundCardNgn` was the whole defect in one function:
     *
     *     export async function fundCardNgn(params) { return { amountNgn: params.amountNgn }; }
     *
     * A customer funded a card three times, the issuer was never told, and ₦2,998 existed only
     * in PulsePay's records.
     */
    expect(ADAPTER).not.toMatch(/function fundCardNgn/);
  });

  it("funds both currencies through one call site", () => {
    /*
     * One call site, not two. Two is how they drifted: the dollar path grew settlement
     * classification, an indeterminate branch and a reconciler, and the naira path grew none of
     * it because it was different code.
     */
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
    /*
     * `if (params.currency !== "USD") return { settlement: "CONFIRMED", … }` is what let a card
     * whose issuer held ₦1 pay ₦2,002 into a wallet — internally consistent, and unrelated to
     * anything the issuer knew.
     */
    expect(ADAPTER).not.toMatch(/currency\s*!==\s*"USD"[\s\S]{0,200}settlement:\s*"CONFIRMED"/);
  });

  it("calls the issuer with the card's currency", () => {
    expect(ADAPTER).toMatch(/withdrawFromVirtualCard\(params\.cardId,\s*params\.amount,\s*currency\)/);
  });
});

describe("the conversion cannot be applied to the wrong currency", () => {
  it("gives naira a one-to-one quote rather than an FX conversion", () => {
    /*
     * A naira card crosses no currency. Running it through `quoteNgnToUsd` would divide the
     * amount by the dollar rate and fund the card with a hundredth of the money.
     */
    expect(FX).toMatch(/export function passThroughNgnQuote/);
    expect(FX).toMatch(/effectiveRate:\s*1/);
  });

  it("charges no FX spread on a naira funding", () => {
    // Any figure other than zero here would be inventing revenue from a conversion that did not happen.
    const quote = FX.slice(FX.indexOf("export function passThroughNgnQuote"));
    expect(quote.slice(0, 400)).toMatch(/fxSpreadNgn:\s*0/);
  });

  it("selects the quote on the card's currency", () => {
    expect(ROUTES).toMatch(
      /cardCurrency === "NGN"\s*\?\s*cardFx\.passThroughNgnQuote\(requestedNgn\)\s*:\s*cardFx\.quoteNgnToUsd\(fxConfig,\s*requestedNgn\)/,
    );
  });

  it("keeps the FX limit gate on the USD path only", () => {
    /*
     * `checkFundingLimits` refuses when the FX rate is inactive and words its refusals about USD
     * funding. Applying it to naira would take naira cards offline whenever the dollar rate was
     * paused, for a conversion that never happens.
     */
    /*
     * Anchored inside the FUND handler specifically. There is an earlier call in the funding
     * PREVIEW route, which is USD-only by construction and is not what this asserts.
     */
    const handler = ROUTES.indexOf('app.post("/api/cards/:cardId/fund"');
    expect(handler).toBeGreaterThan(-1);
    const gate = ROUTES.indexOf("cardFx.checkFundingLimits(", handler);
    expect(gate, "the fund handler does not check funding limits at all").toBeGreaterThan(-1);
    const before = ROUTES.slice(Math.max(0, gate - 400), gate);
    expect(before).toMatch(/cardCurrency === "USD"/);
  });

  it("writes the card ledger row in the card's own currency", () => {
    // A naira movement recorded as USD would make every derived balance and every drift
    // comparison wrong, in a way that reads as a provider disagreement.
    expect(ROUTES).toMatch(/currency:\s*cardCurrency/);
  });

  it("withdraws naira without crossing a rate", () => {
    expect(WITHDRAWAL).toMatch(/nonCrossingQuote\(amount,\s*fxConfig\.baseRate\)/);
  });
});

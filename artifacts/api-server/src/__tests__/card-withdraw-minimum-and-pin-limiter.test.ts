import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (relative: string) => readFileSync(join(__dirname, "..", relative), "utf8");
const codeOnly = (text: string) =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

const ROUTES = codeOnly(read("routes/routes.ts"));
const SECURITY = codeOnly(read("security.ts"));

describe("the withdrawal minimum is enforced before the issuer is called", () => {
  it("names the issuer's floor once, as a constant, in the provider-facts module", () => {
    expect(codeOnly(read("cards/providerConstants.ts"))).toMatch(
      /export const CARD_WITHDRAWAL_MINIMUM_USD = 1;/,
    );
    expect(ROUTES).toContain('from "../cards/providerConstants.js"');
    expect(ROUTES).not.toMatch(/const CARD_WITHDRAWAL_MINIMUM_USD\s*=/);
  });

  it("refuses a sub-minimum withdrawal with a code and the figure", () => {
    const handler = ROUTES.slice(ROUTES.indexOf('app.post("/api/cards/:cardId/withdraw"'));
    const body = handler.slice(0, handler.indexOf("cardWithdrawal.withdrawFromCard"));
    expect(body).toContain("CARD_WITHDRAWAL_BELOW_MINIMUM");
    expect(body).toContain("amount < CARD_WITHDRAWAL_MINIMUM_USD");
    expect(body).toMatch(/minimumUsd: CARD_WITHDRAWAL_MINIMUM_USD/);
  });

  it("checks it BEFORE dispatching to the issuer", () => {
    const handler = ROUTES.slice(ROUTES.indexOf('app.post("/api/cards/:cardId/withdraw"'));
    expect(handler.indexOf("CARD_WITHDRAWAL_BELOW_MINIMUM")).toBeLessThan(
      handler.indexOf("cardWithdrawal.withdrawFromCard"),
    );
  });

  it("does not invent a minimum for naira cards", () => {
    const handler = ROUTES.slice(ROUTES.indexOf('app.post("/api/cards/:cardId/withdraw"'));
    const guard = handler.slice(handler.indexOf("CARD_WITHDRAWAL_BELOW_MINIMUM") - 400);
    expect(guard.slice(0, 500)).toContain('declaredCurrency !== "NGN"');
  });

  it("publishes it on the preview so the client can refuse first", () => {
    const preview = ROUTES.slice(ROUTES.indexOf('app.get("/api/cards/:cardId/withdraw/preview"'));
    const body = preview.slice(0, preview.indexOf("app.post("));
    expect(body).toContain("minimumUsd:");
    expect(body).toContain("meetsMinimum:");
    expect(body).toMatch(/minimumUsd: currency === "USD" \? CARD_WITHDRAWAL_MINIMUM_USD : null/);
  });
});

describe("PIN verification has its own rate-limit bucket", () => {
  it("does not share the money-route limiter", () => {
    expect(ROUTES).toContain('app.post("/api/pin/verify", pinVerifyLimiter,');
    expect(ROUTES).not.toContain('app.post("/api/pin/verify", financialLimiter,');
  });

  it("still has a limiter at all", () => {
    expect(ROUTES).not.toMatch(/app\.post\("\/api\/pin\/verify",\s*async/);
  });

  it("the bucket is separate and sized for navigation, not for money", () => {
    const limiter = SECURITY.slice(SECURITY.indexOf("export const pinVerifyLimiter"));
    const body = limiter.slice(0, limiter.indexOf("});"));
    expect(body).toContain('sharedRateLimitStore("pin-verify")');
    expect(body).toContain("windowMs: 5 * 60_000");
    expect(body).toContain("max: 30");
  });

  it("the money limiter is unchanged — this must not have loosened it", () => {
    const fin = SECURITY.slice(SECURITY.indexOf("export const financialLimiter"));
    const body = fin.slice(0, fin.indexOf("});"));
    expect(body).toContain("windowMs: 60_000");
    expect(body).toContain("max: 10");
    expect(body).toContain('sharedRateLimitStore("financial")');
  });

  it("keyed per user, so one customer cannot exhaust another's allowance", () => {
    const limiter = SECURITY.slice(SECURITY.indexOf("export const pinVerifyLimiter"));
    expect(limiter.slice(0, limiter.indexOf("});"))).toContain("req.session?.userId");
  });
});

describe("the card funding path really does reach the issuer", () => {
  it("records the provider reference on the card transaction", () => {
    const fund = ROUTES.slice(ROUTES.indexOf('app.post("/api/cards/:cardId/fund"'));
    const body = fund.slice(0, fund.indexOf('app.get("/api/cards/:cardId/withdraw/preview"'));
    expect(body).toMatch(/providerRef/);
  });
});

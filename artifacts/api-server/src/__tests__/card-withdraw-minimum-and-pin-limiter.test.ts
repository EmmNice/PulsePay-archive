/**
 * server/__tests__/card-withdraw-minimum-and-pin-limiter.test.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Two bugs found from live evidence, one of them mine.
 *
 * ## 1. Card withdrawal could never succeed below $1, and said so badly
 *
 * Reported as "withdrawing money from your card is not working". The ledger says why —
 * `card_transactions` 12 and 14, both `DEBIT / FAILED`, both $0.50, both with the provider's
 * own words:
 *
 *     "Withdrawal failed — withdrawFromVirtualCard: minimum withdrawal amount is 1 USD"
 *
 * Swerv will not move less than a dollar off a card. Nothing enforced that on our side, so the
 * form accepted $0.50, collected the customer's transaction PIN, called the issuer, and relayed
 * an internal function name back as the explanation.
 *
 * No money was lost — the wallet is credited only after the issuer agrees — but the customer
 * spent a PIN attempt on a request that could never work, and the card's history now holds two
 * failures that were entirely predictable.
 *
 * ## 2. The PIN verify endpoint was sharing the money budget — my regression
 *
 * `financialLimiter` is **10 requests per minute shared across every money route**. The
 * card-section PIN gate shipped with `/api/pin/verify` in that bucket, and the gate runs on
 * every entry to the Cards tab — so a customer moving around their cards spent the money
 * allowance on *view* traffic, and the next fund or withdrawal was refused.
 *
 * That is what "this PIN section is just not responding" was: not a broken keypad, a rate limit
 * hit by a screen that had no business drawing on it. Fixed with a dedicated bucket, because
 * the guard against PIN GUESSING was never the rate limiter — it is `verifyTransferPin`'s
 * four-attempt lock, which is per account and outlives any window.
 */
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
    /*
     * One number for the preview, the route and both clients. Two copies is how they drift.
     *
     * It moved out of `registerRoutes` and into `cards/providerConstants.ts`, which documents the
     * evidence for the value ($0.50 attempts refused with "minimum withdrawal amount is 1 USD") and
     * the rule that it must never become admin-editable. As a local `const` inside a 26,000-line
     * function the rule had nowhere to live: a provider fact and a policy value look identical in
     * source, so the next person asked to make the minimum configurable would have found a bare
     * `= 1` with no reason not to. `cards/__tests__/providerConstants.test.ts` enforces the rest.
     */
    expect(codeOnly(read("cards/providerConstants.ts"))).toMatch(
      /export const CARD_WITHDRAWAL_MINIMUM_USD = 1;/,
    );
    // And the routes read it rather than keeping a second copy.
    expect(ROUTES).toContain('from "../cards/providerConstants.js"');
    expect(ROUTES).not.toMatch(/const CARD_WITHDRAWAL_MINIMUM_USD\s*=/);
  });

  it("refuses a sub-minimum withdrawal with a code and the figure", () => {
    const handler = ROUTES.slice(ROUTES.indexOf('app.post("/api/cards/:cardId/withdraw"'));
    const body = handler.slice(0, handler.indexOf("cardWithdrawal.withdrawFromCard"));
    expect(body).toContain("CARD_WITHDRAWAL_BELOW_MINIMUM");
    expect(body).toContain("amount < CARD_WITHDRAWAL_MINIMUM_USD");
    // The customer needs the number, not just a refusal.
    expect(body).toMatch(/minimumUsd: CARD_WITHDRAWAL_MINIMUM_USD/);
  });

  it("checks it BEFORE dispatching to the issuer", () => {
    /*
     * The ordering is the fix. Checked after the call, this would still produce a FAILED card
     * transaction and a relayed provider error — exactly what was happening.
     */
    const handler = ROUTES.slice(ROUTES.indexOf('app.post("/api/cards/:cardId/withdraw"'));
    expect(handler.indexOf("CARD_WITHDRAWAL_BELOW_MINIMUM")).toBeLessThan(
      handler.indexOf("cardWithdrawal.withdrawFromCard"),
    );
  });

  it("does not invent a minimum for naira cards", () => {
    /*
     * The floor is quoted in dollars by a dollar product. Applying it to the naira card — a
     * different product on the same issuer — would silently create a ₦1 minimum nobody asked for.
     */
    const handler = ROUTES.slice(ROUTES.indexOf('app.post("/api/cards/:cardId/withdraw"'));
    const guard = handler.slice(handler.indexOf("CARD_WITHDRAWAL_BELOW_MINIMUM") - 400);
    expect(guard.slice(0, 500)).toContain('declaredCurrency !== "NGN"');
  });

  it("publishes it on the preview so the client can refuse first", () => {
    const preview = ROUTES.slice(ROUTES.indexOf('app.get("/api/cards/:cardId/withdraw/preview"'));
    const body = preview.slice(0, preview.indexOf("app.post("));
    expect(body).toContain("minimumUsd:");
    expect(body).toContain("meetsMinimum:");
    // Null for a naira card rather than a misleading 1.
    expect(body).toMatch(/minimumUsd: currency === "USD" \? CARD_WITHDRAWAL_MINIMUM_USD : null/);
  });
});

describe("PIN verification has its own rate-limit bucket", () => {
  it("does not share the money-route limiter", () => {
    /*
     * The regression, stated as an assertion. `financialLimiter` is a single shared bucket at
     * 10/minute; a view gate calling it on every screen entry starves the routes that move money.
     */
    expect(ROUTES).toContain('app.post("/api/pin/verify", pinVerifyLimiter,');
    expect(ROUTES).not.toContain('app.post("/api/pin/verify", financialLimiter,');
  });

  it("still has a limiter at all", () => {
    // It spends transfer-PIN attempts, so unlimited it is a lockout vector against the owner.
    expect(ROUTES).not.toMatch(/app\.post\("\/api\/pin\/verify",\s*async/);
  });

  it("the bucket is separate and sized for navigation, not for money", () => {
    const limiter = SECURITY.slice(SECURITY.indexOf("export const pinVerifyLimiter"));
    const body = limiter.slice(0, limiter.indexOf("});"));
    expect(body).toContain('sharedRateLimitStore("pin-verify")');
    // Distinct from financialLimiter's 10-per-minute.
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
    /*
     * Worth pinning because a support screen suggested otherwise. The transaction trace reads
     * `transactions.gateway_transaction_reference`, which card funding never sets — the issuer's
     * reference lives on `card_transactions.provider_ref`. The live row proves the call happened:
     *
     *   card_transactions 13 → CREDIT $0.70 SUCCESS provider_ref "ref_hdiVHC7gZAXNBBrWVihF"
     *
     * So the money reached the card and the trace screen was reading the wrong column. This
     * asserts the write that makes that reference exist, so the funding path cannot quietly stop
     * recording it.
     */
    const fund = ROUTES.slice(ROUTES.indexOf('app.post("/api/cards/:cardId/fund"'));
    const body = fund.slice(0, fund.indexOf('app.get("/api/cards/:cardId/withdraw/preview"'));
    expect(body).toMatch(/providerRef/);
  });
});

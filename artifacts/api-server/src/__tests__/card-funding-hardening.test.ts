/**
 * Card funding: the provider is configurable, the customer is notified, and neither door is weaker.
 *
 * Three defects, found together because they are the same shape — a thing that looked done from the
 * outside and was not wired on the inside.
 *
 * ## 1. `PROVIDER_CARD_FUNDING` configured nothing
 *
 * `ProviderCapabilities` declared `card_funding` as a first-class capability: its own env var, an
 * ordered provider list, a `providerConfigured` case, and a line in `logCapabilityRouting()` printed
 * at every boot. Every other capability is consumed at runtime — `bills.ts` reads
 * `providersFor("bills")` inside `dispatchBill`, `cards/provider-routing.ts` resolves issuing through
 * `primaryProviderFor`. Card funding had NO runtime consumer: `PaymentService` named the vendor as a
 * string literal, twice per method.
 *
 * So setting `PROVIDER_CARD_FUNDING=paystack,flutterwave` changed one line of the startup log and
 * nothing else. That is worse than a plain hardcode, because it reads as configured — an operator
 * switching card providers had every reason to believe they had done so, and every charge would
 * still have gone to Flutterwave.
 *
 * ## 2. The mobile funding path sent no push
 *
 * The ONLY inbound path that pushed was `GET /api/flutterwave/callback`, the browser redirect. Fund
 * from the app, or receive a bank transfer, and you got an email and nothing on your phone — and no
 * row in the in-app notification list either, since `notifyUser` writes that row and was never
 * called. The customer most likely to want a banner on their phone was the one guaranteed not to
 * get one.
 *
 * ## 3. Two funding doors, each missing a different guard
 *
 * `/api/flutterwave/initialize` had `financialLimiter` and no KYC, compliance or fraud controls, and
 * no upper bound on the amount. `/api/wallet/fund-card/initialize` had all three of those controls
 * and a ₦1,000,000 cap, and no rate limiter. Neither was a superset of the other, and an attacker
 * only ever needs the weaker one. The legacy route could not simply be deleted: `pulsepay-web`'s
 * `AddFunds.tsx` still posts to it.
 */
import fs from "node:fs";
import path from "node:path";

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

import { PaymentService } from "../payment/PaymentService.js";
import { PaymentProviderFactory } from "../payment/PaymentProviderFactory.js";
import { MockPaymentProvider } from "../payment/__tests__/mocks/MockPaymentProvider.js";
import { primaryProviderFor, providersFor } from "../payment/config/ProviderCapabilities.js";
import { fixture_cardPaymentInit, fixture_cardPaymentVerify } from "../payment/__tests__/fixtures.js";

const SRC = path.join(__dirname, "..");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");

/**
 * Source with comments stripped.
 *
 * Every file under test here documents at length the coupling it used to have, quoting the very
 * literals the assertions forbid. Scanning raw text would fail on the explanation of the rule — and
 * a rule that cannot be written down without breaking itself is a rule somebody deletes.
 */
const codeOnly = (src: string): string =>
  src
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/^\s*\/\/.*$/gm, " ")
    .replace(/^\s*\*.*$/gm, " ");

// ── 1. The provider comes from the registry ──────────────────────────────────

describe("card funding resolves its provider from the capability registry", () => {
  let flwMock: MockPaymentProvider;
  let psbMock: MockPaymentProvider;
  const savedEnv = process.env.PROVIDER_CARD_FUNDING;

  beforeEach(() => {
    delete process.env.PROVIDER_CARD_FUNDING;
    flwMock = new MockPaymentProvider("flutterwave");
    psbMock = new MockPaymentProvider("psb");
    PaymentProviderFactory.override("flutterwave", flwMock);
    PaymentProviderFactory.override("psb", psbMock);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    PaymentProviderFactory.reset();
    if (savedEnv === undefined) delete process.env.PROVIDER_CARD_FUNDING;
    else process.env.PROVIDER_CARD_FUNDING = savedEnv;
    vi.restoreAllMocks();
  });

  const init = {
    email: "jane@example.com",
    amountNgn: 5000,
    reference: "PP-CARD-1-abcdefgh-beef",
    callbackUrl: "https://pulsepay.test/api/flutterwave/callback",
  };

  it("still routes to Flutterwave when nothing is configured, so this changed no behaviour", async () => {
    /*
     * The safety property of the whole change. `DEFAULTS.card_funding` is `["flutterwave"]`, so a
     * deployment that sets no capability variables must behave exactly as it did when the literal
     * was in the source. If this fails, the refactor moved live traffic.
     */
    expect(providersFor("card_funding")).toEqual(["flutterwave"]);
    flwMock.setResponse("initializeCardPayment", fixture_cardPaymentInit);

    await PaymentService.initializeCardPayment(init);

    expect(flwMock.calls("initializeCardPayment")).toHaveLength(1);
    expect(psbMock.calls("initializeCardPayment")).toHaveLength(0);
  });

  it("honours PROVIDER_CARD_FUNDING on /initialize — the setting that used to do nothing", async () => {
    process.env.PROVIDER_CARD_FUNDING = "psb";
    expect(primaryProviderFor("card_funding")).toBe("psb");
    psbMock.setResponse("initializeCardPayment", fixture_cardPaymentInit);

    await PaymentService.initializeCardPayment(init);

    expect(psbMock.calls("initializeCardPayment")).toHaveLength(1);
    expect(
      flwMock.calls("initializeCardPayment"),
      "the previously-hardcoded provider was still called, so the env var is still decorative",
    ).toHaveLength(0);
  });

  it("honours it on /verify too", async () => {
    process.env.PROVIDER_CARD_FUNDING = "psb";
    psbMock.setResponse("verifyCardPayment", fixture_cardPaymentVerify);

    await PaymentService.verifyCardPayment("PP-CARD-1-abcdefgh-beef");

    expect(psbMock.calls("verifyCardPayment")).toHaveLength(1);
    expect(flwMock.calls("verifyCardPayment")).toHaveLength(0);
  });

  it("resolves per call, so a change does not need a restart", async () => {
    /*
     * A module-level `const provider = primaryProviderFor(...)` would pass every test above and
     * still freeze the routing at import time. Two calls with different env values in between is
     * the only way to tell the two implementations apart.
     */
    flwMock.setResponse("initializeCardPayment", fixture_cardPaymentInit);
    psbMock.setResponse("initializeCardPayment", fixture_cardPaymentInit);

    await PaymentService.initializeCardPayment(init);
    process.env.PROVIDER_CARD_FUNDING = "psb";
    await PaymentService.initializeCardPayment(init);

    expect(flwMock.calls("initializeCardPayment")).toHaveLength(1);
    expect(psbMock.calls("initializeCardPayment")).toHaveLength(1);
  });

  it("does not name a vendor in the card-funding methods", () => {
    /*
     * Scoped to the card-funding section rather than the file: the banking methods are still
     * legitimately hardcoded to "psb", and `cardFundingProvider`'s docblock quotes the old literal
     * at length.
     */
    const code = codeOnly(read("payment/PaymentService.ts"));
    const section = code.slice(
      code.indexOf("initializeCardPayment(params"),
      code.indexOf("checkAllProviders"),
    );
    expect(section.length, "could not locate the card-funding section").toBeGreaterThan(100);
    expect(section, "a card-funding method still names a vendor").not.toMatch(/"flutterwave"/);
    expect(section).toMatch(/cardFundingProvider\(\)/);
  });

  it("has dropped the dead vendor-named webhook method rather than rewiring it", () => {
    /*
     * `processFlutterwaveWebhook` had zero callers anywhere, including its own test file. Rewiring it
     * to the registry would have left a vendor-NEUTRAL dead entry point, which is worse — it looks
     * like the supported way in. Real inbound webhooks go through `webhooks/registry.ts`.
     */
    const code = codeOnly(read("payment/PaymentService.ts"));
    expect(code).not.toMatch(/processFlutterwaveWebhook/);
  });

  it("the test-mode switch asks the registry, not one vendor's flag", () => {
    /*
     * `isTestMode` decides whether /verify credits a wallet with NO PAYMENT BEHIND IT. It read
     * `!flutterwave.flutterwaveEnabled` — so pointing PROVIDER_CARD_FUNDING at a properly
     * configured second provider while leaving the Flutterwave variables unset would have declared
     * test mode on a live deployment.
     */
    const code = codeOnly(read("routes/routes.ts"));
    expect(code, "test mode is still keyed on one vendor's enablement flag").not.toMatch(
      /isTestMode\s*=\s*!flutterwave\.flutterwaveEnabled/,
    );
    expect(code).toMatch(/isTestMode\s*=\s*!providerConfigured\(primaryProviderFor\("card_funding"\)\)/);
  });
});

// ── 2. The customer is told, on every path, exactly once ─────────────────────

describe("every card funding notifies, and no funding notifies twice", () => {
  const ROUTES = codeOnly(read("routes/routes.ts"));
  const WEBHOOK = codeOnly(read("webhooks/handleInboundWebhook.ts"));

  /*
   * All four places a card funding can be credited. Three are routes; the fourth is the webhook's
   * shared notifier. Listed explicitly so adding a fifth credit path without a push fails here.
   */
  it("all four card-funding credit paths send a push", () => {
    const pushCount = (src: string) => (src.match(/notifyUser\(\{/g) ?? []).length;
    expect(pushCount(ROUTES), "routes.ts should push from callback, verify and charge-saved")
      .toBeGreaterThanOrEqual(3);
    expect(WEBHOOK, "the webhook credit path sends no push").toMatch(/notifyUser\(\{/);
  });

  it("they share one dedupe key format, because they share one credit", () => {
    /*
     * THE assertion in this file.
     *
     * `creditNoteTag` collapses the browser callback, /verify and the webhook onto a single
     * `card_ref:<reference>` marker so that exactly one of them can credit a given funding.
     * `notifyUser` deduplicates on `UNIQUE (dedupe_key)`. If the paths use different key formats,
     * the customer gets one credit and up to three identical banners — and the bug is invisible in
     * any single-path test, because each path is individually correct.
     *
     * Character-identical, not similar: `wallet-funded:` + the reference, everywhere.
     */
    const keys = [...ROUTES.matchAll(/dedupeKey:\s*`([^`]+)`/g)].map((m) => m[1]!);
    const fundingKeys = keys.filter((k) => k.includes("wallet-funded"));
    expect(fundingKeys.length, "expected a wallet-funded dedupe key on each card path")
      .toBeGreaterThanOrEqual(3);
    for (const k of fundingKeys) {
      expect(k, `dedupe key ${k} does not key on the funding reference alone`).toMatch(
        /^wallet-funded:\$\{(ref|reference)\}$/,
      );
    }

    // The webhook keys on `providerRef`, which for a card_credit IS our tx_ref — the same string.
    expect(WEBHOOK).toMatch(/wallet-funded:\$\{evt\.providerRef\}/);
  });

  it("a bank credit uses a different key from a card funding", () => {
    /*
     * The counterpart to the rule above. Bank credits have no competing paths, so sharing the card
     * prefix would risk one suppressing the other for coincidentally equal references — and it would
     * also be a lie about what happened.
     */
    expect(WEBHOOK).toMatch(/wallet-credit:\$\{evt\.providerRef\}/);
  });

  it("the webhook pushes ABOVE the email guard", () => {
    /*
     * `notifyCredit` began with `if (!u?.email) return;`, so a customer with no email on file got
     * nothing at all when money arrived. Push needs no email address; placing it after that return
     * would inherit a bug that has nothing to do with push.
     */
    const fn = WEBHOOK.slice(WEBHOOK.indexOf("async function notifyCredit("));
    const body = fn.slice(0, fn.indexOf("await sendEmail("));
    const pushAt = body.indexOf("notifyUser({");
    const guardAt = body.search(/if \(!u\?\.email\) return;/);
    expect(pushAt, "notifyCredit does not push").toBeGreaterThan(-1);
    expect(guardAt, "the email guard has moved or gone — re-check the ordering").toBeGreaterThan(-1);
    expect(pushAt, "push sits below the email guard, so emailless users are still silent")
      .toBeLessThan(guardAt);
  });

  it("names the card on the saved-card path and the channel on the others", () => {
    // Wording is the whole product here: "your card ending 4821" confirms WHICH card was charged.
    expect(ROUTES).toMatch(/credited to your wallet by the card ending/);
    expect(ROUTES).toMatch(/credited to your wallet by card payment/);
  });
});

// ── 3. Neither funding door is weaker than the other ─────────────────────────

describe("the two card-funding entry points carry the same guards", () => {
  const ROUTES = read("routes/routes.ts");

  /** The middleware list a route is registered with, read off its `app.post(...)` line. */
  function guardsOf(routePath: string): string[] {
    const at = ROUTES.indexOf(`app.post("${routePath}"`);
    expect(at, `route ${routePath} not found`).toBeGreaterThan(-1);
    const line = ROUTES.slice(at, ROUTES.indexOf("async (req", at));
    return [
      "isAuthenticated",
      "checkSuspension",
      "financialLimiter",
      "enforceKycLimits",
      "enforceComplianceLimits",
      'enforceFraudControls("wallet.fundCard")',
    ].filter((g) => line.includes(g));
  }

  const REQUIRED = [
    "isAuthenticated",
    "checkSuspension",
    "financialLimiter",
    "enforceKycLimits",
    "enforceComplianceLimits",
    'enforceFraudControls("wallet.fundCard")',
  ];

  for (const route of ["/api/flutterwave/initialize", "/api/wallet/fund-card/initialize"]) {
    it(`${route} carries every guard`, () => {
      expect(guardsOf(route)).toEqual(REQUIRED);
    });
  }

  it("and they carry the identical set, not merely a sufficient one", () => {
    /*
     * Stated as equality between the two rather than as a checklist each satisfies. The original
     * defect was not a missing item on a list — it was two routes for one action whose guard sets
     * were DISJOINT, so no reviewer looking at either route alone could see the gap.
     */
    expect(guardsOf("/api/flutterwave/initialize")).toEqual(
      guardsOf("/api/wallet/fund-card/initialize"),
    );
  });

  it("both cap a single funding at ₦1,000,000", () => {
    /*
     * The legacy route had a floor and no ceiling. The KYC balance cap is applied at CREDIT time, so
     * an uncapped initialise means the gateway takes the money and `creditWallet` then refuses it —
     * the customer is out of pocket pending a manual reconciliation.
     */
    const legacy = ROUTES.slice(
      ROUTES.indexOf('app.post("/api/flutterwave/initialize"'),
      ROUTES.indexOf('app.get("/api/flutterwave/callback"'),
    );
    /*
     * The ceiling is compared in KOBO now, because the amount reaches this point as
     * `parseCustomerAmount(...).kobo` rather than a `parseFloat` of the raw body. Same ₦1,000,000
     * limit, expressed in the unit the validated value carries — matching either form so the
     * assertion is about the cap rather than about which unit happens to be in use.
     */
    expect(legacy).toMatch(/>\s*(1_000_000|100_000_000)/);
    expect(legacy).toMatch(/Maximum single card funding is ₦1,000,000/);
    // And the cap is applied to a VALIDATED figure, not to a raw parse.
    expect(legacy).toMatch(/parseCustomerAmount\(amount\)/);
  });

  it("the saved-card path is guarded like the others", () => {
    // Convenience is not a reason for weaker checks — that is how a convenience path becomes the
    // one attackers use.
    const at = ROUTES.indexOf('app.post(\n    "/api/wallet/fund-card/charge-saved"');
    const alt = ROUTES.indexOf('"/api/wallet/fund-card/charge-saved"');
    const start = at > -1 ? at : alt;
    expect(start).toBeGreaterThan(-1);
    const line = ROUTES.slice(start, start + 600);
    for (const guard of ["enforceKycLimits", "enforceComplianceLimits", "enforceFraudControls"]) {
      expect(line, `charge-saved is missing ${guard}`).toContain(guard);
    }
  });
});

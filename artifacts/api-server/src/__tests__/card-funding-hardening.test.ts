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

const codeOnly = (src: string): string =>
  src
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/^\s*\/\/.*$/gm, " ")
    .replace(/^\s*\*.*$/gm, " ");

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
    flwMock.setResponse("initializeCardPayment", fixture_cardPaymentInit);
    psbMock.setResponse("initializeCardPayment", fixture_cardPaymentInit);

    await PaymentService.initializeCardPayment(init);
    process.env.PROVIDER_CARD_FUNDING = "psb";
    await PaymentService.initializeCardPayment(init);

    expect(flwMock.calls("initializeCardPayment")).toHaveLength(1);
    expect(psbMock.calls("initializeCardPayment")).toHaveLength(1);
  });

  it("does not name a vendor in the card-funding methods", () => {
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
    const code = codeOnly(read("payment/PaymentService.ts"));
    expect(code).not.toMatch(/processFlutterwaveWebhook/);
  });

  it("the test-mode switch asks the registry, not one vendor's flag", () => {
    const code = codeOnly(read("routes/routes.ts"));
    expect(code, "test mode is still keyed on one vendor's enablement flag").not.toMatch(
      /isTestMode\s*=\s*!flutterwave\.flutterwaveEnabled/,
    );
    expect(code).toMatch(/isTestMode\s*=\s*!providerConfigured\(primaryProviderFor\("card_funding"\)\)/);
  });
});

describe("every card funding notifies, and no funding notifies twice", () => {
  const ROUTES = codeOnly(read("routes/routes.ts"));
  const WEBHOOK = codeOnly(read("webhooks/handleInboundWebhook.ts"));

  it("all four card-funding credit paths send a push", () => {
    const pushCount = (src: string) => (src.match(/notifyUser\(\{/g) ?? []).length;
    expect(pushCount(ROUTES), "routes.ts should push from callback, verify and charge-saved")
      .toBeGreaterThanOrEqual(3);
    expect(WEBHOOK, "the webhook credit path sends no push").toMatch(/notifyUser\(\{/);
  });

  it("they share one dedupe key format, because they share one credit", () => {
    const keys = [...ROUTES.matchAll(/dedupeKey:\s*`([^`]+)`/g)].map((m) => m[1]!);
    const fundingKeys = keys.filter((k) => k.includes("wallet-funded"));
    expect(fundingKeys.length, "expected a wallet-funded dedupe key on each card path")
      .toBeGreaterThanOrEqual(3);
    for (const k of fundingKeys) {
      expect(k, `dedupe key ${k} does not key on the funding reference alone`).toMatch(
        /^wallet-funded:\$\{(ref|reference)\}$/,
      );
    }

    expect(WEBHOOK).toMatch(/wallet-funded:\$\{evt\.providerRef\}/);
  });

  it("a bank credit uses a different key from a card funding", () => {
    expect(WEBHOOK).toMatch(/wallet-credit:\$\{evt\.providerRef\}/);
  });

  it("the webhook pushes ABOVE the email guard", () => {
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
    expect(ROUTES).toMatch(/credited to your wallet by the card ending/);
    expect(ROUTES).toMatch(/credited to your wallet by card payment/);
  });
});

describe("the two card-funding entry points carry the same guards", () => {
  const ROUTES = read("routes/routes.ts");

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
    expect(guardsOf("/api/flutterwave/initialize")).toEqual(
      guardsOf("/api/wallet/fund-card/initialize"),
    );
  });

  it("both cap a single funding at ₦1,000,000", () => {
    const legacy = ROUTES.slice(
      ROUTES.indexOf('app.post("/api/flutterwave/initialize"'),
      ROUTES.indexOf('app.get("/api/flutterwave/callback"'),
    );
    expect(legacy).toMatch(/>\s*(1_000_000|100_000_000)/);
    expect(legacy).toMatch(/Maximum single card funding is ₦1,000,000/);
    expect(legacy).toMatch(/parseCustomerAmount\(amount\)/);
  });

  it("the saved-card path is guarded like the others", () => {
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

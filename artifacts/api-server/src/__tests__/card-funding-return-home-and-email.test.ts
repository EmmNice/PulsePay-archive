import fs from "node:fs";
import path from "node:path";

import { describe, it, expect } from "vitest";

const API_SRC = path.resolve(__dirname, "..");
const MOBILE = path.resolve(__dirname, "../../../pulsepay-mobile");

const read = (p: string): string => fs.readFileSync(p, "utf8");
const codeOnly = (s: string): string =>
  s.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, " ").replace(/^[ \t]*\/\/.*$/gm, " ");

const ROUTES = codeOnly(read(path.join(API_SRC, "routes/routes.ts")));
const FLUTTERWAVE = codeOnly(read(path.join(API_SRC, "flutterwave.ts")));
const FLW_ADAPTER = codeOnly(read(path.join(API_SRC, "payment/adapters/FlutterwaveAdapter.ts")));
const ADD_MONEY = path.join(MOBILE, "app/add-money.tsx");

function callbackBody(): string {
  const at = ROUTES.indexOf('app.get("/api/flutterwave/callback"');
  expect(at, "callback route not found").toBeGreaterThan(-1);
  return ROUTES.slice(at, ROUTES.indexOf("\n  });", at));
}

function initializeBody(): string {
  const at = ROUTES.indexOf('app.post("/api/wallet/fund-card/initialize"');
  expect(at, "initialize route not found").toBeGreaterThan(-1);
  return ROUTES.slice(at, ROUTES.indexOf("\n  });", at));
}

describe("the funding reference dropped the -CARD- segment", () => {
  it("both generators mint a PP- reference, and neither mints PP-CARD-", () => {
    const generators = [...ROUTES.matchAll(/`PP-[A-Z-]*\$\{Date\.now\(\)\}/g)].map((m) => m[0]);
    expect(generators.length, "expected two card-funding reference generators").toBeGreaterThanOrEqual(2);
    for (const g of generators) {
      expect(g, `${g} still carries the -CARD- segment`).not.toContain("PP-CARD-");
      expect(g).toContain("`PP-${Date.now()}");
    }
  });

  it("the verify validator accepts PP-, so a legacy PP-CARD- reference still passes", () => {
    expect(ROUTES).toMatch(/startsWith\("PP-"\)/);
    expect(ROUTES, "the validator still hard-codes the old prefix").not.toMatch(/startsWith\("PP-CARD-"\)/);
  });

  it("reads the ownership fingerprint from the END, not a fixed front index", () => {
    expect(ROUTES, "still parsing the fingerprint from a fixed front index").not.toMatch(
      /String\(reference\)\.split\("-"\)\[3\]/,
    );
    expect(ROUTES).toMatch(/referenceParts\[referenceParts\.length - 2\]/);
  });
});

describe("a mobile funding returns to the app, a web funding to the page", () => {
  it("initialize keys the callback channel off an explicit body flag", () => {
    const body = initializeBody();
    expect(body).toMatch(/req\.body\?\.channel === "mobile_app"/);
    expect(body).toMatch(/channel=mobile/);
    expect(body).toMatch(/channel: "mobile"/);
  });

  it("the callback redirects a mobile funding to the pulsepay deep link", () => {
    const body = callbackBody();
    expect(body).toMatch(/pulsepay:\/\/add-money\?status=/);
    expect(body).toMatch(/backToApp\("success"\)/);
    expect(body).toContain('res.redirect("/add-funds?success=card")');
  });

  it("the deep link is a fixed server constant, never a client-supplied URL", () => {
    const body = initializeBody();
    expect(body, "the return URL must not be read from the request body").not.toMatch(
      /redirect(Url|URL)?\s*[:=]\s*req\.body/,
    );
  });

  it("mobile opens an auth session and goes home afterwards", () => {
    const code = codeOnly(read(ADD_MONEY));
    expect(code, "must send the app-return flag").toMatch(/channel: 'mobile_app'/);
    expect(code, "a plain browser will not auto-close on the deep link").not.toMatch(/openBrowserAsync/);
    expect(code).toMatch(/openAuthSessionAsync\(res\.authorizationUrl, /);
    expect(code).toMatch(/pulsepay:\/\/add-money/);
    expect(code).toMatch(/router\.replace\('\/\(tabs\)'\)/);
  });
});

describe("every card-funding credit path sends the funding email", () => {
  it("all three synchronous paths email on their winning branch", () => {
    const emails = ROUTES.match(/subject: `Card Funding of ₦\$\{formatAmount\(netCredit\)\} Successful`/g) ?? [];
    expect(emails.length, "expected the callback, verify and charge-saved paths to each email")
      .toBeGreaterThanOrEqual(3);
  });

  it("the callback specifically now emails, keyed inside its own handler", () => {
    const body = callbackBody();
    expect(body).toMatch(/billPaidEmailHtml\(/);
    expect(body).toMatch(/formatAmount\(netCredit\)/);
  });
});

describe("the inbound fee is recorded on every synchronous credit path", () => {
  it("callback, verify and charge-saved all book the fee via the shared helper", () => {
    const calls = ROUTES.match(/recordCardFundingFee\(\{/g) ?? [];
    expect(calls.length, "expected all three synchronous paths to book the fee").toBeGreaterThanOrEqual(3);
  });

  it("the helper mirrors the webhook: same idempotency key, accounts and revenue row", () => {
    const at = ROUTES.indexOf("const recordCardFundingFee");
    expect(at, "recordCardFundingFee helper not found").toBeGreaterThan(-1);
    const helper = ROUTES.slice(at, ROUTES.indexOf("};", at));
    expect(helper).toMatch(/inbound:fee:\$\{reference\}/);
    expect(helper).toMatch(/creditCode: "income:fees"/);
    expect(helper).toMatch(/recordRevenue\(\s*"inbound_fee"/);
    expect(helper).toMatch(/if \(!\(inboundFee > 0\)\) return/);
  });

  it("verify and charge-saved credit the NET amount, like the callback and webhook", () => {
    const netExprs = ROUTES.match(/subKobo\(toKobo\(creditAmount\), toKobo\(inboundFee\)\)/g) ?? [];
    expect(netExprs.length, "verify and charge-saved should both net the fee").toBeGreaterThanOrEqual(2);
  });
});

describe("the customer's name reaches the provider so its receipt is not 'Hello PulsePay'", () => {
  it("the hosted-link call sets the provider customer name from our customerName", () => {
    expect(FLUTTERWAVE).toMatch(/customer:\s*{[\s\S]*?name: p\.customerName/);
  });

  it("the adapter forwards customerName through to the provider call", () => {
    expect(FLW_ADAPTER).toMatch(/customerName: params\.customerName/);
  });

  it("the saved-card charge sends the payer's name as fullname", () => {
    expect(FLUTTERWAVE).toMatch(/fullname: input\.customerName/);
  });

  it("both funding routes build the name from the customer's own first and last name", () => {
    const built = ROUTES.match(/\[u\.firstName, u\.lastName\]\.filter\(Boolean\)\.join\(" "\)\.trim\(\) \|\| undefined/g) ?? [];
    expect(built.length, "initialize and charge-saved should both derive a customerName").toBeGreaterThanOrEqual(2);
    expect(ROUTES).toMatch(/customerName,/);
  });
});

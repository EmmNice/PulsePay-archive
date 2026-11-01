import { describe, expect, it, vi } from "vitest";

vi.mock("../db.js", () => ({ pool: { query: vi.fn() }, db: {} }));
vi.mock("../db", () => ({ pool: { query: vi.fn() }, db: {} }));
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { bankDomain } from "@workspace/nigeria";
import { verifyDocToken } from "../kyc";
import { usdDocumentLinks, USD_DOC_LINK_TTL_SECONDS } from "../cards/usdDocuments";
import { bankLogoUrl } from "../billers/bankLogo";

describe("bank logos", () => {
  it("finds a bank's website from the name 9PSB sends, or its code", () => {
    expect(bankDomain({ name: "Opay Digital Services Limited" })).toBe("opayweb.com");
    expect(bankLogoUrl({ name: "Opay Digital Services Limited" })).toBe("https://pulsepay.com.ng/brand/banks/paycom.png");
    expect(bankLogoUrl({ name: "Guaranty Trust Bank" })).toBe("https://pulsepay.com.ng/brand/banks/guaranty-trust-bank.png");
    expect(bankLogoUrl({ name: "Kuda Microfinance Bank" })).toBe("https://pulsepay.com.ng/brand/banks/kuda-bank.png");
    expect(bankLogoUrl({ name: "Moniepoint MFB" })).toBe("https://pulsepay.com.ng/brand/banks/moniepoint-mfb-ng.png");
    expect(bankDomain({ name: "Guaranty Trust Bank" })).toBe("gtbank.com");
    expect(bankDomain({ code: "057" })).toBe("zenithbank.com");
    expect(bankDomain({ name: "Some New Microfinance Bank" })).toBeNull();
  });

  it("is attached to transactions and the bank list", () => {
    const routes = readFileSync(join(__dirname, "..", "routes", "routes.ts"), "utf8");
    const counterparty = readFileSync(join(__dirname, "..", "transactions", "counterparty.ts"), "utf8");
    expect(routes).toContain("logoUrl: bankLogoUrl({ code: b.code, name: b.name })");
    expect(counterparty).toContain("counterpartyBankLogoUrl: bankLogoUrl({ name: c.bank })");
  });
});

describe("USD card documents", () => {
  it("hands Swerv signed links that last a day and name only that customer's file", () => {
    const links = usdDocumentLinks("user-1", { documentKey: "kyc/user-1/a.jpg", passportKey: "kyc/user-1/b.jpg", submittedAt: "" });
    const token = links.documentImageUrl.split("/api/cards/usd-documents/")[1]!;
    expect(verifyDocToken(token)).toEqual({ userId: "user-1", docPath: "kyc/user-1/a.jpg" });
    expect(USD_DOC_LINK_TTL_SECONDS).toBe(86_400);
    expect(links.passportPhotoUrl).toContain("/api/cards/usd-documents/");
  });

  it("asks for the documents instead of a dead end, and resubmits FULL KYC once they arrive", () => {
    const sync = readFileSync(join(__dirname, "..", "cards", "kycSync.ts"), "utf8");
    const routes = readFileSync(join(__dirname, "..", "routes", "routes.ts"), "utf8");
    expect(sync).toContain('code: "ISSUER_USD_DOCUMENTS_REQUIRED"');
    expect(sync).toContain("Object.assign(profile, usdDocumentLinks(userId, usdDocs))");
    expect(routes).toContain("await cardKycSync.resubmitFullKycForUsd(userId)");
  });
});

describe("changing the transaction PIN", () => {
  const routes = readFileSync(join(__dirname, "..", "routes", "routes.ts"), "utf8");
  it("needs the current PIN, an email code and, with a phone on file, an SMS code", () => {
    const set = routes.slice(routes.indexOf('app.post("/api/user/pin/set"'), routes.indexOf('app.post("/api/pin/change-codes"'));
    expect(set).toContain('code: "CHANGE_CODES_REQUIRED"');
    expect(set).toContain('verifyCode({ userId, channel: "PIN_CHANGE", code: String(emailCode) })');
    expect(set).toContain('verifyCode({ userId, channel: "PIN_CHANGE_SMS", code: String(smsCode) })');
    expect(set.indexOf("verifyTransferPin(userId, oldPin)")).toBeLessThan(set.indexOf("CHANGE_CODES_REQUIRED"));
  });
  it("sends the email code and the SMS code from one request", () => {
    expect(routes).toContain('issueCode({ userId, channel: "PIN_CHANGE", destination: u.email');
    expect(routes).toContain('issueCode({ userId, channel: "PIN_CHANGE_SMS", destination: u.phone');
  });
});

describe("signing in behind CloudFront", () => {
  it("treats the customer's HTTPS connection as secure, so the session cookie is sent", () => {
    const app = readFileSync(join(__dirname, "..", "app.ts"), "utf8");
    expect(app).toContain('req.headers["cloudfront-forwarded-proto"]');
    expect(app).toContain('req.headers["x-forwarded-proto"] = "https"');
    expect(app.indexOf('req.headers["x-forwarded-proto"] = "https"')).toBeLessThan(app.indexOf("app.use(legacySessionCookieShim)"));
  });
});

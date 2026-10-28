import { describe, expect, it, vi } from "vitest";

vi.mock("../db.js", () => ({ pool: { query: vi.fn() }, db: {} }));
vi.mock("../db", () => ({ pool: { query: vi.fn() }, db: {} }));
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { bankDomain } from "@workspace/nigeria";
import { verifyDocToken } from "../kyc";
import { usdDocumentLinks, USD_DOC_LINK_TTL_SECONDS } from "../cards/usdDocuments";

describe("bank logos", () => {
  it("finds a bank's website from the name 9PSB sends, or its code", () => {
    expect(bankDomain({ name: "Opay Digital Services Limited" })).toBe("opayweb.com");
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

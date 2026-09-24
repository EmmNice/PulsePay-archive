import fs from "fs";
import path from "path";

import { describe, it, expect } from "vitest";

const ROUTES = path.resolve(__dirname, "../routes/routes.ts");

const source = fs
  .readFileSync(ROUTES, "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/^[ \t]*\/\/.*$/gm, "");

const qrBlock = (() => {
  const start = source.indexOf("app.get(\"/api/qr/merchant\"");
  const end = source.indexOf("app.get(\"/api/business/verification\"");
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
})();

const registerRoute = (() => {
  const start = qrBlock.indexOf("app.post(\n    \"/api/qr/merchant\"");
  const fallback = qrBlock.indexOf("\"/api/qr/merchant\"", qrBlock.indexOf("app.post"));
  const from = start > -1 ? start : fallback;
  const end = qrBlock.indexOf("/api/qr/codes/fixed");
  expect(from).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(from);
  return qrBlock.slice(from, end);
})();

describe("merchant registration takes no identity from the client", () => {
  it("never reads a TIN out of the request body", () => {
    expect(registerRoute).not.toMatch(/req\.body[^\n]*\btin\b/);
    expect(registerRoute).not.toMatch(/\btin\b[^\n]*req\.body/);
    expect(registerRoute).not.toMatch(/body\s*\.\s*tin/);
    expect(registerRoute).not.toMatch(/body\s*\[\s*["']tin["']\s*\]/);
  });

  it("never reads a settlement account out of the request body", () => {
    expect(registerRoute).not.toMatch(/body[^\n]*accountNo/i);
    expect(registerRoute).not.toMatch(/accountNo[^\n]*req\.body/i);
    expect(registerRoute).not.toMatch(/body[^\n]*accountNumber/i);
  });

  it("takes the TIN from the approved business verification", () => {
    expect(registerRoute).toContain("businessVerifications");
    expect(registerRoute).toMatch(/application\.tin/);
    expect(registerRoute).toMatch(/businessVerifications\.status\s*,\s*"APPROVED"/);
  });

  it("takes the settlement account from the caller's own virtual account", () => {
    expect(registerRoute).toMatch(/storage\.getVirtualAccount\(\s*userId\s*\)/);
    expect(registerRoute).toMatch(/accountNo:\s*va\.accountNumber/);
  });

  it("refuses rather than proceeding when the TIN or the account is missing", () => {
    expect(registerRoute).toContain("TIN_REQUIRED");
    expect(registerRoute).toContain("SETTLEMENT_ACCOUNT_MISSING");
    expect(registerRoute).toContain("KYB_REQUIRED");
  });

  it("records the registration as a security event", () => {
    expect(registerRoute).toContain("qr_merchant_registered");
  });
});

describe("code issuance stays inside the caller's own merchant", () => {
  it("scopes the dynamic code's parent to the caller", () => {
    const dynamic = qrBlock.slice(
      qrBlock.indexOf("/api/qr/codes/dynamic"),
      qrBlock.indexOf("/api/qr/codes/:id/status"),
    );
    expect(dynamic).not.toMatch(/body[^\n]*subMerchantNo/);
    expect(dynamic).toMatch(/storage\.getQrCodeById\(\s*userId\s*,/);
  });

  it("scopes status changes and lookups to the caller", () => {
    for (const call of ["getQrCodeById", "setQrCodeStatus", "listQrCodes"]) {
      const uses = qrBlock.match(new RegExp(`storage\\.${call}\\([^)]*`, "g")) ?? [];
      expect(uses.length).toBeGreaterThan(0);
      for (const use of uses) expect(use).toContain("userId");
    }
  });
});

describe("decoding a scanned code moves no money", () => {
  const decode = qrBlock.slice(qrBlock.indexOf("/api/qr/decode"));

  it("does not debit, credit or transfer", () => {
    for (const forbidden of [
      "creditWallet",
      "debitWallet",
      "createTransaction",
      "createBankTransfer",
      "applyTransferFee",
    ]) {
      expect(decode).not.toContain(forbidden);
    }
  });

  it("refuses a code that is not ours instead of pretending it is invalid", () => {
    expect(decode).toContain("unsupported");
    expect(decode).toMatch(/resolveQrCodeOwner/);
  });

  it("is rate limited", () => {
    expect(decode).toContain("accountLookupLimiter");
  });
});

describe("every QR route requires a session", () => {
  it("authenticates all of them", () => {
    const declarations = qrBlock.match(/app\.(get|post|patch)\(\s*\n?\s*["'][^"']*["']/g) ?? [];
    expect(declarations.length).toBeGreaterThanOrEqual(6);
    const routeChunks = qrBlock.split(/app\.(?=get\(|post\(|patch\()/).slice(1);
    expect(routeChunks.length).toBeGreaterThanOrEqual(6);
    for (const chunk of routeChunks) {
      expect(chunk.slice(0, 400)).toContain("isAuthenticated");
    }
  });
});

/**
 * A customer may ask for a QR code. They may not say whose it is.
 *
 * ## Why this is a test and not just a code review note
 *
 * 9PSB's `qr/merchant` needs a TIN and a settlement account number. Both are
 * trivially available in `req.body`, and taking them from there would make the
 * endpoint work perfectly in every manual test anyone would think to run.
 *
 * It would also mean:
 *
 *  - **any customer could register a merchant under any tax identity they typed.**
 *    The only TIN in this system reached `business_verifications` because a human
 *    checked it against a CAC registration. A TIN read from a request body has had
 *    no such check, and merchant registration at 9PSB is not reversible — they
 *    expose no delete-merchant endpoint. That is a money-laundering control
 *    failure, not a validation gap.
 *
 *  - **any customer could point settlements at a stranger's account.** The
 *    settlement account is the destination for every payment the code ever takes.
 *    A client-supplied `accountNo` is an instruction to pay somebody else.
 *
 * The settlement account is read from `storage.getVirtualAccount(userId)`
 * specifically, and that matters beyond ownership: it is the same active 9PSB
 * `virtual_accounts` row that `describeAccountOwner` attributes inbound credits
 * by. Because the two agree, money arriving against a code lands somewhere the
 * existing credit path already knows how to attribute. A different account —
 * however legitimately obtained — would settle into somewhere attribution cannot
 * resolve, and end up quarantined.
 *
 * These are assertions about the SOURCE because the property is "this value never
 * comes from there", and the honest way to check that is to look.
 */
import fs from "fs";
import path from "path";

import { describe, it, expect } from "vitest";

const ROUTES = path.resolve(__dirname, "../routes/routes.ts");

/** Comments stripped, so no assertion can be satisfied by prose. */
const source = fs
  .readFileSync(ROUTES, "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/^[ \t]*\/\/.*$/gm, "");

/**
 * The QR block, sliced between its own section heading and the next one.
 *
 * Slicing rather than scanning the whole file so that an unrelated route reading
 * `req.body.tin` elsewhere — the KYB submit endpoint legitimately does, since that
 * is where a TIN is first collected for a human to check — cannot fail this.
 */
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
    /*
     * Covers the shapes this would realistically be written in — destructuring,
     * dotted access, and bracket access — because "we do not do that" has to hold
     * however somebody spells it.
     */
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
    // And only from an APPROVED one — a PENDING application has been checked by
    // nobody, so its TIN is still just something the customer typed.
    expect(registerRoute).toMatch(/businessVerifications\.status\s*,\s*"APPROVED"/);
  });

  it("takes the settlement account from the caller's own virtual account", () => {
    expect(registerRoute).toMatch(/storage\.getVirtualAccount\(\s*userId\s*\)/);
    // The value actually sent to 9PSB is that account, not anything else.
    expect(registerRoute).toMatch(/accountNo:\s*va\.accountNumber/);
  });

  it("refuses rather than proceeding when the TIN or the account is missing", () => {
    // An approved application with a null TIN is a real state — the column is
    // nullable and older applications predate anyone asking for one.
    expect(registerRoute).toContain("TIN_REQUIRED");
    expect(registerRoute).toContain("SETTLEMENT_ACCOUNT_MISSING");
    expect(registerRoute).toContain("KYB_REQUIRED");
  });

  it("records the registration as a security event", () => {
    // Irreversible at 9PSB, and it binds a tax identity to a payout account. If
    // the TIN later turns out to be someone else's, this is the only record of
    // when it was used and where it pointed.
    expect(registerRoute).toContain("qr_merchant_registered");
  });
});

describe("code issuance stays inside the caller's own merchant", () => {
  it("scopes the dynamic code's parent to the caller", () => {
    const dynamic = qrBlock.slice(
      qrBlock.indexOf("/api/qr/codes/dynamic"),
      qrBlock.indexOf("/api/qr/codes/:id/status"),
    );
    /*
     * Taking `subMerchantNo` straight from the body would let anyone mint a
     * payment request against another merchant's identity: the money would settle
     * to that merchant and the request would carry their name.
     */
    expect(dynamic).not.toMatch(/body[^\n]*subMerchantNo/);
    expect(dynamic).toMatch(/storage\.getQrCodeById\(\s*userId\s*,/);
  });

  it("scopes status changes and lookups to the caller", () => {
    // Every storage call in the block that touches a specific code passes userId.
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
    /*
     * The decode endpoint exists to identify a counterparty, not to pay one. If
     * paying by QR is added later it must go through the existing internal
     * transfer path, which already carries the PIN step-up, the limit checks and
     * the fraud controls — not a second settlement path grown quietly out of a
     * lookup endpoint.
     */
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
    /*
     * 9PSB expose no endpoint that settles a scanned NIBSS QR, so a third-party
     * merchant code is readable but not payable. Reporting it as invalid would
     * send the customer to argue with a merchant whose code works fine.
     */
    expect(decode).toContain("unsupported");
    expect(decode).toMatch(/resolveQrCodeOwner/);
  });

  it("is rate limited", () => {
    // It turns a scanned string into a named counterparty, which is a lookup worth
    // bounding even though it moves nothing.
    expect(decode).toContain("accountLookupLimiter");
  });
});

describe("every QR route requires a session", () => {
  it("authenticates all of them", () => {
    const declarations = qrBlock.match(/app\.(get|post|patch)\(\s*\n?\s*["'][^"']*["']/g) ?? [];
    expect(declarations.length).toBeGreaterThanOrEqual(6);
    // Each declaration is followed by isAuthenticated before the handler body.
    const routeChunks = qrBlock.split(/app\.(?=get\(|post\(|patch\()/).slice(1);
    expect(routeChunks.length).toBeGreaterThanOrEqual(6);
    for (const chunk of routeChunks) {
      expect(chunk.slice(0, 400)).toContain("isAuthenticated");
    }
  });
});

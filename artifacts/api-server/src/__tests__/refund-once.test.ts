import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { parseTransferIdFromReference } = await import("../admin/refundOnce");

const SRC = path.resolve(__dirname, "..");
const codeOnly = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");
const ROUTES = codeOnly(fs.readFileSync(path.join(SRC, "routes", "routes.ts"), "utf8"));
const GUARD = codeOnly(fs.readFileSync(path.join(SRC, "admin", "refundOnce.ts"), "utf8"));

describe("the transfer reference parser", () => {
  it("reads a transfer's own ledger reference", () => {
    expect(parseTransferIdFromReference("PP-XFER-7")).toBe(7);
    expect(parseTransferIdFromReference("PP-XFER-12345")).toBe(12345);
  });

  it("does NOT treat the refund credit's own key as a transfer reference", () => {
    expect(parseTransferIdFromReference("XFER-REFUND-7")).toBeNull();
  });

  it("refuses anything that is not exactly that shape", () => {
    for (const ref of ["XFER-7", "PP-XFER-", "PP-XFER-abc", "prefix-PP-XFER-7", "PP-XFER-7-suffix", "", null, undefined]) {
      expect(parseTransferIdFromReference(ref as any), String(ref)).toBeNull();
    }
  });
});

describe("the guard checks all three routes money can already have gone back by", () => {
  it("treats an internal reconciliation key as proof of a refund", () => {
    expect(GUARD).toMatch(/XFER-REFUND-\|REFUND-\|VAULT-AF-/);
  });

  it("treats a reversal transaction type as proof of a refund", () => {
    expect(GUARD).toMatch(/reversal\|refund/);
  });

  it("looks for an existing XFER-REFUND credit for the same transfer", () => {
    expect(GUARD).toContain("`XFER-REFUND-${transferId}`");
  });

  it("looks for a support case already resolved with a refund", () => {
    expect(GUARD).toContain("supportTickets.refundIssued");
    expect(GUARD).toContain("supportTickets.transactionId");
  });

  it("does not move money or write anything", () => {
    expect(GUARD).not.toMatch(/db\s*\.\s*(insert|update|delete)\b/);
    expect(GUARD).not.toContain("creditWallet");
    expect(GUARD).not.toContain("debitWallet");
  });
});

describe("the balance adjustment consults it", () => {
  const handler = (): string => {
    const start = ROUTES.indexOf('"/api/admin/users/:userId/balance"');
    expect(start, "the balance route moved").toBeGreaterThan(-1);
    return ROUTES.slice(start, start + 6_000);
  };

  it("refuses a credit when a refund already exists", () => {
    const body = handler();
    expect(body).toContain("findExistingRefund");
    expect(body).toContain("REFUND_ALREADY_ISSUED");
    expect(body).toMatch(/status\(409\)/);
  });

  it("checks only for a CREDIT, never for a debit", () => {
    expect(handler()).toMatch(/parsed > 0 && sourceTransactionId != null/);
  });

  it("audits the refusal, even though nothing moved", () => {
    expect(handler()).toContain("BALANCE_CREDIT_REFUSED_DUPLICATE_REFUND");
  });

  it("rejects a malformed source id rather than skipping the check", () => {
    expect(handler()).toMatch(/Number\.isFinite\(sourceId\)/);
  });

  it("still applies every control the adjustment already had", () => {
    const body = handler();
    expect(body).toContain("balanceCapForWallet");
    expect(body).toContain("creditWallet");
    expect(body).toContain("BALANCE_CREDIT");
  });
});

describe("the trace screen names the transaction it is acting on", () => {
  it("sends sourceTransactionId with the adjustment", () => {
    const trace = codeOnly(
      fs.readFileSync(path.resolve(SRC, "../../pulsepay-web/src/components/admin/TransactionTrace.tsx"), "utf8"),
    );
    expect(trace).toMatch(/sourceTransactionId: txId/);
  });
});

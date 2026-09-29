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

/*
 * These controls used to live in `PATCH /api/admin/users/:userId/balance`, which applied a balance change
 * immediately. That route is retired; the adjustment is now a request that a second administrator
 * approves, and the money moves in the approve handler. Every control below had to move with it — the
 * point of this suite is that none of them was lost in the move.
 */
describe("the balance adjustment approval consults it", () => {
  const approveHandler = (): string => {
    const start = ROUTES.indexOf('"/api/admin/balance-adjustments/:id/approve"');
    expect(start, "the approve route moved").toBeGreaterThan(-1);
    const end = ROUTES.indexOf("\n  app.", start + 10);
    return ROUTES.slice(start, end > start ? end : start + 8_000);
  };

  const createHandler = (): string => {
    const start = ROUTES.indexOf('app.post("/api/admin/balance-adjustments"');
    expect(start, "the create route moved").toBeGreaterThan(-1);
    const end = ROUTES.indexOf("\n  app.", start + 10);
    return ROUTES.slice(start, end > start ? end : start + 8_000);
  };

  it("refuses a credit when a refund already exists", () => {
    const body = approveHandler();
    expect(body).toContain("findExistingRefund");
    expect(body).toContain("REFUND_ALREADY_ISSUED");
    expect(body).toMatch(/status\(409\)/);
  });

  it("checks only for a CREDIT, never for a debit", () => {
    expect(approveHandler()).toMatch(/direction === "CREDIT" && request\.sourceTransactionId != null/);
  });

  it("re-checks at approval rather than trusting the check made when it was raised", () => {
    // The request can sit in the queue for hours. A refund issued in the meantime must still be seen.
    const body = approveHandler();
    const guardAt = body.indexOf("findExistingRefund");
    const moneyAt = body.indexOf("storage.creditWallet");
    expect(guardAt).toBeGreaterThan(-1);
    expect(moneyAt).toBeGreaterThan(-1);
    expect(guardAt, "the guard must run before the money moves").toBeLessThan(moneyAt);
  });

  it("audits the refusal, even though nothing moved", () => {
    expect(approveHandler()).toContain("BALANCE_CREDIT_REFUSED_DUPLICATE_REFUND");
  });

  it("rejects a malformed source id rather than skipping the check", () => {
    // Coercing a bad id to null would leave the request looking unlinked and quietly disable the
    // duplicate-refund guard, which keys off exactly this field.
    const body = createHandler();
    expect(body).toMatch(/Number\.isFinite\(sourceId\)/);
    expect(body).toContain("INVALID_SOURCE_TRANSACTION");
  });

  it("still applies every control the adjustment already had", () => {
    const body = approveHandler();
    expect(body).toContain("balanceCapForWallet");
    expect(body).toContain("creditWallet");
  });

  it("no longer lets the retired route move money at all", () => {
    const start = ROUTES.indexOf('"/api/admin/users/:userId/balance"');
    expect(start, "the retired route should still answer, with a pointer").toBeGreaterThan(-1);
    const end = ROUTES.indexOf("\n  app.", start + 10);
    const body = ROUTES.slice(start, end > start ? end : start + 4_000);
    expect(body).toContain("DIRECT_BALANCE_ADJUSTMENT_RETIRED");
    expect(body).not.toContain("creditWallet");
    expect(body).not.toContain("debitWallet");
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

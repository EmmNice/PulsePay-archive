/**
 * The same complaint cannot be refunded twice.
 *
 * ## The incident
 *
 * Reported: *"a refund was made on a same ticket yesterday and today I did reconciliation and the
 * person was funded again — that should never happen."*
 *
 * Money left by two different doors. The transfer-refund path is idempotent and always has been: its
 * credit carries `XFER-REFUND-<transferId>` against a UNIQUE INDEX, so one transfer mints exactly one
 * reversal however many times it is asked. But *Force Reconcile / Refund* on the trace screen is a
 * manual balance adjustment that creates money from a typed amount and referenced NOTHING — no
 * transaction, no transfer, no case. The two doors could not see each other.
 *
 * These tests pin the guard and, just as importantly, pin what it must NOT block: a legitimate credit
 * and any debit. A control that refuses correct work gets switched off.
 */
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
    // `transferLedgerReference` mints exactly this shape.
    expect(parseTransferIdFromReference("PP-XFER-7")).toBe(7);
    expect(parseTransferIdFromReference("PP-XFER-12345")).toBe(12345);
  });

  it("does NOT treat the refund credit's own key as a transfer reference", () => {
    /*
     * `XFER-REFUND-7` is the CREDIT that returned the money. It must fall to signal 1 ("this
     * transaction is itself the refund") rather than being read as transfer 7 — otherwise the message
     * an operator sees names the wrong thing.
     */
    expect(parseTransferIdFromReference("XFER-REFUND-7")).toBeNull();
  });

  it("refuses anything that is not exactly that shape", () => {
    // A loose parse would start matching unrelated keys and refuse legitimate adjustments.
    for (const ref of ["XFER-7", "PP-XFER-", "PP-XFER-abc", "prefix-PP-XFER-7", "PP-XFER-7-suffix", "", null, undefined]) {
      expect(parseTransferIdFromReference(ref as any), String(ref)).toBeNull();
    }
  });
});

describe("the guard checks all three routes money can already have gone back by", () => {
  it("treats an internal reconciliation key as proof of a refund", () => {
    // These prefixes are minted only by refund paths — the same set customerFacing.ts strips.
    expect(GUARD).toMatch(/XFER-REFUND-\|REFUND-\|VAULT-AF-/);
  });

  it("treats a reversal transaction type as proof of a refund", () => {
    expect(GUARD).toMatch(/reversal\|refund/);
  });

  it("looks for an existing XFER-REFUND credit for the same transfer", () => {
    /*
     * Reached when the operator is looking at the ORIGINAL debit rather than at the credit — which is
     * why the refund key is deterministic rather than random.
     */
    expect(GUARD).toContain("`XFER-REFUND-${transferId}`");
  });

  it("looks for a support case already resolved with a refund", () => {
    // The record a second operator on a second day would never think to check.
    expect(GUARD).toContain("supportTickets.refundIssued");
    expect(GUARD).toContain("supportTickets.transactionId");
  });

  it("does not move money or write anything", () => {
    /*
     * Advisory by construction. A guard that could also correct things becomes a second money path,
     * and the point of this one is that it has no authority at all.
     */
    expect(GUARD).not.toMatch(/db\s*\.\s*(insert|update|delete)\b/);
    expect(GUARD).not.toContain("creditWallet");
    expect(GUARD).not.toContain("debitWallet");
  });
});

describe("the balance adjustment consults it", () => {
  /** The adjustment handler body. */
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
    /*
     * A debit is a correction taking money BACK. Blocking it because a refund happened would be
     * backwards — an existing refund is often the very reason for it.
     */
    expect(handler()).toMatch(/parsed > 0 && sourceTransactionId != null/);
  });

  it("audits the refusal, even though nothing moved", () => {
    /*
     * A refused double refund is exactly the event worth finding later: it says an operator believed a
     * refund was owed when one had already been paid, which is a handover problem rather than a
     * technical one.
     */
    expect(handler()).toContain("BALANCE_CREDIT_REFUSED_DUPLICATE_REFUND");
  });

  it("rejects a malformed source id rather than skipping the check", () => {
    // Silently ignoring an unparseable id would turn the guard off for that request.
    expect(handler()).toMatch(/Number\.isFinite\(sourceId\)/);
  });

  it("still applies every control the adjustment already had", () => {
    const body = handler();
    // The balance cap and the atomic credit are untouched by this change.
    expect(body).toContain("balanceCapForWallet");
    expect(body).toContain("creditWallet");
    expect(body).toContain("BALANCE_CREDIT");
  });
});

describe("the trace screen names the transaction it is acting on", () => {
  it("sends sourceTransactionId with the adjustment", () => {
    /*
     * Without this the guard cannot fire, because the endpoint would again be referencing nothing.
     * The trace is the only place in the console this adjustment is reachable from.
     */
    const trace = codeOnly(
      fs.readFileSync(path.resolve(SRC, "../../pulsepay-web/src/components/admin/TransactionTrace.tsx"), "utf8"),
    );
    expect(trace).toMatch(/sourceTransactionId: txId/);
  });
});

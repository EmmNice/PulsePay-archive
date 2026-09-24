import { describe, it, expect } from "vitest";

import {
  classifyFundResponse,
  confirmFundingInLedger,
  fundingDefinitelyFailed,
  SwervFundNotSettledError,
  SWERV_FUND_SETTLED_STATUS,
  SWERV_FUND_FAILED_STATUSES,
  SWERV_FUND_LEDGER_CONFIRMED_STATUSES,
} from "../fundSettlement.js";
import type { SwervTransactionEnvelope } from "../types.js";

const settled: SwervTransactionEnvelope = {
  message: "ok",
  transaction: {
    id: "txn_001",
    reference: "SWV-001",
    status: "COMPLETED",
    category: "funding",
    type: "CREDIT",
  },
};

describe("a COMPLETED funding is settled", () => {
  it("is what Swerv confirmed, spelled once", () => {
    expect(SWERV_FUND_SETTLED_STATUS).toBe("COMPLETED");
  });

  it("settles and carries both identifiers", () => {
    const result = classifyFundResponse(settled);
    expect(result.kind).toBe("settled");
    if (result.kind !== "settled") return;
    expect(result.providerTransactionId).toBe("txn_001");
    expect(result.providerReference).toBe("SWV-001");
    expect(result.providerStatus).toBe("COMPLETED");
  });

  it("accepts any casing", () => {
    for (const status of ["completed", "Completed", "COMPLETED", " completed "]) {
      const result = classifyFundResponse({ transaction: { status } });
      expect(result.kind, status).toBe("settled");
    }
  });

  it("settles even when the ids are absent, because the STATUS is the settlement", () => {
    const result = classifyFundResponse({ transaction: { status: "COMPLETED" } });
    expect(result.kind).toBe("settled");
    if (result.kind !== "settled") return;
    expect(result.providerTransactionId).toBeNull();
    expect(result.providerReference).toBeNull();
  });

  it("normalises a blank id to null rather than an empty string", () => {
    const result = classifyFundResponse({ transaction: { status: "COMPLETED", id: "   ", reference: "" } });
    if (result.kind !== "settled") throw new Error("expected settled");
    expect(result.providerTransactionId).toBeNull();
    expect(result.providerReference).toBeNull();
  });
});

describe("a named terminal status is a definite failure", () => {
  it.each([...SWERV_FUND_FAILED_STATUSES])("%s refunds", (status) => {
    const result = classifyFundResponse({ transaction: { status } });
    expect(result.kind).toBe("failed");
    if (result.kind !== "failed") return;
    expect(result.providerStatus).toBe(status);
    expect(result.reason).toContain(status);
  });

  it("covers the statuses a provider actually uses to decline", () => {
    for (const status of ["FAILED", "DECLINED", "REVERSED"]) {
      expect(SWERV_FUND_FAILED_STATUSES.has(status), status).toBe(true);
    }
  });

  it("accepts both spellings of cancelled, because providers disagree about the l", () => {
    expect(classifyFundResponse({ transaction: { status: "CANCELLED" } }).kind).toBe("failed");
    expect(classifyFundResponse({ transaction: { status: "CANCELED" } }).kind).toBe("failed");
  });
});

describe("everything else is indeterminate, and must not refund", () => {
  it.each(["PENDING", "PROCESSING", "IN_PROGRESS", "QUEUED", "SOMETHING_NEW", "ok"])(
    "%s is indeterminate",
    (status) => {
      const result = classifyFundResponse({ transaction: { status } });
      expect(result.kind).toBe("indeterminate");
    },
  );

  it("treats APPROVED as indeterminate, not settled", () => {
    expect(classifyFundResponse({ transaction: { status: "APPROVED" } }).kind).toBe("indeterminate");
  });

  it("treats a transaction with no status as indeterminate", () => {
    const result = classifyFundResponse({ transaction: { id: "txn_001" } });
    expect(result.kind).toBe("indeterminate");
    if (result.kind !== "indeterminate") return;
    expect(result.reason).toContain("no status");
  });

  it("treats a body with no transaction as indeterminate — the exact old fixture", () => {
    const result = classifyFundResponse({ message: "ok" });
    expect(result.kind).toBe("indeterminate");
    if (result.kind !== "indeterminate") return;
    expect(result.reason).toContain("no transaction object");
  });

  it("treats undefined and null as indeterminate", () => {
    expect(classifyFundResponse(undefined).kind).toBe("indeterminate");
    expect(classifyFundResponse(null).kind).toBe("indeterminate");
  });

  it("never throws on a malformed envelope", () => {
    for (const bad of [{}, { transaction: null }, { transaction: 42 }, { transaction: { status: 7 } }] as unknown[]) {
      expect(() => classifyFundResponse(bad as SwervTransactionEnvelope)).not.toThrow();
      expect(classifyFundResponse(bad as SwervTransactionEnvelope).kind).toBe("indeterminate");
    }
  });
});

describe("the error a caller has to branch on", () => {
  it("reports a definite failure for a named terminal status", () => {
    const err = new SwervFundNotSettledError({
      kind: "failed",
      providerStatus: "DECLINED",
      reason: "declined",
      providerTransactionId: null,
      providerReference: null,
    });
    expect(err.isDefiniteFailure).toBe(true);
    expect(fundingDefinitelyFailed(err)).toBe(true);
  });

  it("does NOT report a definite failure for an unknown outcome", () => {
    const err = new SwervFundNotSettledError({
      kind: "indeterminate",
      providerStatus: "PENDING",
      reason: "pending",
      providerTransactionId: null,
      providerReference: null,
    });
    expect(err.isDefiniteFailure).toBe(false);
    expect(fundingDefinitelyFailed(err)).toBe(false);
  });

  it("does not report a definite failure for a transport error", () => {
    for (const err of [
      new Error("socket hang up"),
      new Error("ETIMEDOUT"),
      { status: 502 },
      undefined,
      null,
      "a string",
    ]) {
      expect(fundingDefinitelyFailed(err), String(err)).toBe(false);
    }
  });

  it("carries the settlement so the caller can report the reason", () => {
    const err = new SwervFundNotSettledError({
      kind: "indeterminate",
      providerStatus: "PENDING",
      reason: "the card issuer reported the funding as PENDING, which is not a settled state",
      providerTransactionId: null,
      providerReference: null,
    });
    expect(err.settlement.reason).toContain("PENDING");
    expect(err.name).toBe("SwervFundNotSettledError");
    expect(err).toBeInstanceOf(Error);
  });
});

describe("funding and withdrawal are deliberately NOT symmetric", () => {
  it("COMPLETED settles a funding, which is the opposite of withdrawal", async () => {
    expect(classifyFundResponse(settled).kind).toBe("settled");

    const { SwervAdapter } = await import("../../SwervAdapter.js");
    expect(new SwervAdapter().withdrawalSettlement).toBe("CONFIRMED_BY_WEBHOOK");
  });
});

describe("the identifiers on a NON-settled outcome", () => {
  const processingEnvelope = {
    message: "Card funding is processing",
    transaction: {
      id: "txn_qNCUfMLaQpkuDQt5f5br",
      reference: "ref_CtwaxBewswESpHeKjby2",
      status: "PROCESSING",
    },
  } as never;

  it("carries the transaction id and reference through an indeterminate outcome", () => {
    const settlement = classifyFundResponse(processingEnvelope);
    expect(settlement.kind).toBe("indeterminate");
    if (settlement.kind === "settled") throw new Error("expected indeterminate");
    expect(settlement.providerTransactionId).toBe("txn_qNCUfMLaQpkuDQt5f5br");
    expect(settlement.providerReference).toBe("ref_CtwaxBewswESpHeKjby2");
  });

  it("carries them through a definite failure too", () => {
    const settlement = classifyFundResponse({
      transaction: { id: "txn_failed", reference: "ref_failed", status: "FAILED" },
    } as never);
    expect(settlement.kind).toBe("failed");
    if (settlement.kind === "settled") throw new Error("expected failed");
    expect(settlement.providerTransactionId).toBe("txn_failed");
    expect(settlement.providerReference).toBe("ref_failed");
  });

  it("reports null rather than an empty string when the issuer sends neither", () => {
    const settlement = classifyFundResponse({
      transaction: { id: "", reference: "   ", status: "PROCESSING" },
    } as never);
    if (settlement.kind === "settled") throw new Error("expected indeterminate");
    expect(settlement.providerTransactionId).toBeNull();
    expect(settlement.providerReference).toBeNull();
  });
});

describe("confirming a funding against the issuer's card ledger", () => {
  const PROVIDER_TRANSACTION_ID = "txn_abc";

  it("confirms when a record matching the transaction id reports COMPLETED", () => {
    const outcome = confirmFundingInLedger(
      [{ id: "txn_other", status: "COMPLETED" }, { id: "txn_abc", status: "COMPLETED" }],
      PROVIDER_TRANSACTION_ID,
    );
    expect(outcome.kind).toBe("confirmed");
    if (outcome.kind !== "confirmed") return;
    expect(outcome.providerStatus).toBe("COMPLETED");
  });

  it("never confirms by provider reference, even when it is the only matching value", () => {
    const outcome = confirmFundingInLedger(
      [{ id: "txn_different", reference: "ref_abc", status: "SUCCESS" }],
      PROVIDER_TRANSACTION_ID,
    );
    expect(outcome.kind).toBe("not-confirmed");
  });

  it("keeps APPROVED pending even on an exact transaction-id match", () => {
    const outcome = confirmFundingInLedger(
      [{ id: "txn_abc", status: "approved" }],
      PROVIDER_TRANSACTION_ID,
    );
    expect(outcome.kind).toBe("not-confirmed");
    if (outcome.kind !== "not-confirmed") return;
    expect(outcome.reason).toContain("APPROVED");
  });

  it("accepts only definitive completed/success/settled ledger statuses", () => {
    expect([...SWERV_FUND_LEDGER_CONFIRMED_STATUSES].sort()).toEqual([
      "COMPLETED",
      "SETTLED",
      "SUCCESS",
      "SUCCESSFUL",
    ]);
    for (const status of ["APPROVED", "AUTHORIZED", "PENDING", "PROCESSING"]) {
      expect(
        confirmFundingInLedger([{ id: "txn_abc", status }], PROVIDER_TRANSACTION_ID).kind,
        status,
      ).toBe("not-confirmed");
    }
  });

  it("does NOT confirm a funding that is still processing", () => {
    const outcome = confirmFundingInLedger([{ id: "txn_abc", status: "PROCESSING" }], PROVIDER_TRANSACTION_ID);
    expect(outcome.kind).toBe("not-confirmed");
    if (outcome.kind !== "not-confirmed") return;
    expect(outcome.reason).toMatch(/PROCESSING/);
  });

  it("does NOT turn a ledger refusal into a failure — a refund is not this function's decision", () => {
    for (const status of ["DECLINED", "FAILED", "REVERSED", "CANCELLED", "EXPIRED"]) {
      const outcome = confirmFundingInLedger([{ id: "txn_abc", status }], PROVIDER_TRANSACTION_ID);
      expect(outcome.kind, `${status} must not confirm`).toBe("not-confirmed");
      if (outcome.kind !== "not-confirmed") continue;
      expect(outcome.reason, `${status} must be named in the reason`).toContain(status);
    }
  });

  it("refuses to confirm without an identifier, however suggestive the ledger looks", () => {
    const ledgerFullOfSuccesses = [
      { id: "txn_1", status: "COMPLETED" },
      { id: "txn_2", status: "COMPLETED" },
    ];
    for (const providerTransactionId of [null, undefined, "", "   "]) {
      const outcome = confirmFundingInLedger(ledgerFullOfSuccesses, providerTransactionId);
      expect(outcome.kind).toBe("not-confirmed");
      if (outcome.kind !== "not-confirmed") continue;
      expect(outcome.reason).toMatch(/no provider transaction id/i);
    }
  });

  it("does not match an empty ledger identifier against an empty search key", () => {
    expect(confirmFundingInLedger([{ id: "", reference: "  ", status: "COMPLETED" }], PROVIDER_TRANSACTION_ID).kind).toBe(
      "not-confirmed",
    );
  });

  it("does not confirm when the funding is simply not in the ledger yet", () => {
    const outcome = confirmFundingInLedger([{ id: "txn_someone_else", status: "COMPLETED" }], PROVIDER_TRANSACTION_ID);
    expect(outcome.kind).toBe("not-confirmed");
    if (outcome.kind !== "not-confirmed") return;
    expect(outcome.reason).toMatch(/no ledger record matches/i);
  });

  it("treats a matching record with no status as unproven", () => {
    for (const status of [undefined, null, "", "   "]) {
      const outcome = confirmFundingInLedger([{ id: "txn_abc", status }], PROVIDER_TRANSACTION_ID);
      expect(outcome.kind).toBe("not-confirmed");
    }
  });

  it("handles an empty ledger without throwing", () => {
    expect(confirmFundingInLedger([], PROVIDER_TRANSACTION_ID).kind).toBe("not-confirmed");
  });
});

import type { SwervTransactionEnvelope } from "./types.js";
import { mapSwervFundingStatus } from "./status.js";

export const SWERV_FUND_SETTLED_STATUS = "COMPLETED";

export const SWERV_FUND_FAILED_STATUSES: ReadonlySet<string> = new Set([
  "FAILED",
  "DECLINED",
  "REJECTED",
  "CANCELLED",
  "CANCELED",
  "REVERSED",
  "EXPIRED",
]);

export type FundSettlement =
  | {
      kind: "settled";
      providerTransactionId: string | null;
      providerReference: string | null;
      providerStatus: string;
    }
  | {
      kind: "failed";
      reason: string;
      providerStatus: string | null;
      providerTransactionId: string | null;
      providerReference: string | null;
    }
  | {
      kind: "indeterminate";
      reason: string;
      providerStatus: string | null;
      providerTransactionId: string | null;
      providerReference: string | null;
    };

function nonEmpty(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

export function classifyFundResponse(
  envelope: SwervTransactionEnvelope | undefined | null,
): FundSettlement {
  const transaction = envelope?.transaction;
  const rawStatus = nonEmpty(transaction?.status);

  const providerTransactionId = nonEmpty(transaction?.id);
  const providerReference = nonEmpty(transaction?.reference);

  if (!rawStatus) {
    return {
      kind: "indeterminate",
      providerStatus: null,
      providerTransactionId,
      providerReference,
      reason: transaction
        ? "the fund response carried a transaction with no status"
        : "the fund response carried no transaction object",
    };
  }

  const status = rawStatus.toUpperCase();

  if (status === SWERV_FUND_SETTLED_STATUS) {
    return {
      kind: "settled",
      providerTransactionId,
      providerReference,
      providerStatus: status,
    };
  }

  if (SWERV_FUND_FAILED_STATUSES.has(status)) {
    return {
      kind: "failed",
      providerStatus: status,
      providerTransactionId,
      providerReference,
      reason: `the card issuer reported the funding as ${status}`,
    };
  }

  return {
    kind: "indeterminate",
    providerStatus: status,
    providerTransactionId,
    providerReference,
    reason: `the card issuer reported the funding as ${status}, which is not a settled state`,
  };
}

export class SwervFundNotSettledError extends Error {
  readonly settlement: Extract<FundSettlement, { kind: "failed" | "indeterminate" }>;

  constructor(settlement: Extract<FundSettlement, { kind: "failed" | "indeterminate" }>) {
    super(`Swerv card funding not settled: ${settlement.reason}`);
    this.name = "SwervFundNotSettledError";
    this.settlement = settlement;
  }

  get isDefiniteFailure(): boolean {
    return this.settlement.kind === "failed";
  }
}

export function fundingDefinitelyFailed(err: unknown): boolean {
  return err instanceof SwervFundNotSettledError && err.isDefiniteFailure;
}

export const SWERV_FUND_LEDGER_CONFIRMED_STATUSES: ReadonlySet<string> = new Set([
  "COMPLETED",
  "SUCCESS",
  "SUCCESSFUL",
  "SETTLED",
]);

export type LedgerConfirmation =
  | {
      kind: "confirmed";
      providerStatus: string;
    }
  | {
      kind: "not-confirmed";
      reason: string;
    };

export interface LedgerRecord {
  id?: string | null;
  reference?: string | null;
  status?: string | null;
}

export function confirmFundingInLedger(
  records: readonly LedgerRecord[],
  providerTransactionId: string | null | undefined,
): LedgerConfirmation {
  const exactId = nonEmpty(providerTransactionId);
  if (!exactId) {
    return {
      kind: "not-confirmed",
      reason:
        "the funding response carried no provider transaction id, so its ledger record cannot be located deterministically",
    };
  }

  const match = records.find((record) => nonEmpty(record?.id) === exactId);

  if (!match) {
    return {
      kind: "not-confirmed",
      reason: `no ledger record matches provider transaction id ${exactId} yet`,
    };
  }

  const status = String(match.status ?? "").trim().toUpperCase();
  if (status === "") {
    return { kind: "not-confirmed", reason: "the matching ledger record carried no status" };
  }
  if (mapSwervFundingStatus(status) === "SUCCESS") {
    return { kind: "confirmed", providerStatus: status };
  }

  return {
    kind: "not-confirmed",
    reason: `the matching ledger record reports ${status}, which is not a confirmed settlement`,
  };
}

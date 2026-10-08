export interface BalanceAdjustmentInput {
  userId: string;
  amount: number;
  reason: string;
  evidence: string;
}

export type BalanceAdjustmentSubmission =
  | { awaitingApproval: true; message: string }
  | { awaitingApproval: false; simulated: true; override: boolean }
  | { awaitingApproval: false; simulated: false; override: true };

type Requester = (
  method: string,
  url: string,
  data?: unknown,
  options?: { idempotencyKey?: string },
) => Promise<Response>;

/**
 * Runs the one balance-adjustment intent. Finance Admin stops after the durable request; Super Admin
 * immediately submits that same request through the audited approval endpoint. The stable key makes
 * both calls replay the original response after a timeout instead of creating or executing twice.
 */
export async function submitBalanceAdjustment(opts: {
  request: Requester;
  input: BalanceAdjustmentInput;
  isSuperAdmin: boolean;
  idempotencyKey: string;
}): Promise<BalanceAdjustmentSubmission> {
  const raised = await opts.request(
    "POST",
    "/api/admin/balance-adjustments",
    opts.input,
    { idempotencyKey: opts.idempotencyKey },
  );
  const raisedBody = await raised.json().catch(() => ({} as any));

  if (!opts.isSuperAdmin) {
    return {
      awaitingApproval: true,
      message:
        raisedBody.message ||
        "A second authorised administrator must approve this before the balance moves.",
    };
  }

  const requestId = Number(raisedBody?.request?.id);
  if (!Number.isInteger(requestId) || requestId <= 0) {
    throw new Error("The balance request was created without a valid approval reference.");
  }

  const approved = await opts.request(
    "POST",
    `/api/admin/balance-adjustments/${requestId}/approve`,
    undefined,
    { idempotencyKey: `${opts.idempotencyKey}:approve` },
  );
  const approvedBody = await approved.json().catch(() => ({} as any));

  if (approvedBody.simulated === true) {
    return { awaitingApproval: false, simulated: true, override: approvedBody.override === true };
  }
  if (
    approvedBody?.request?.state !== "EXECUTED" ||
    !approvedBody?.request?.executedTransactionId ||
    approvedBody.override !== true
  ) {
    throw new Error("The server did not confirm that this Super Admin adjustment moved the balance.");
  }

  return { awaitingApproval: false, simulated: false, override: true };
}

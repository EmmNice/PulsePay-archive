import type { AdjustmentDirection } from "./balanceAdjustment.js";

/**
 * Runs the wallet debit chokepoint's single-transaction risk assessment after a caller-owned
 * database transaction commits. The route calls it only once the wallet/ledger/request transaction
 * resolves, so a rollback cannot produce a false alert.
 */
export async function assessBalanceAdjustmentAfterCommit(input: {
  userId: string;
  direction: AdjustmentDirection;
  amount: number;
  simulated: boolean;
}): Promise<void> {
  if (input.simulated || input.direction !== "DEBIT") return;
  const { assessHighValue } = await import("../risk/highValue.js");
  await assessHighValue({ userId: input.userId, singleNgn: input.amount });
}

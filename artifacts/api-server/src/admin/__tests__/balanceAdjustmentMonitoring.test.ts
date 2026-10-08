import { beforeEach, describe, expect, it, vi } from "vitest";

const assessHighValue = vi.fn().mockResolvedValue(undefined);
vi.mock("../../risk/highValue.js", () => ({ assessHighValue }));

const { assessBalanceAdjustmentAfterCommit } = await import("../balanceAdjustmentMonitoring.js");

beforeEach(() => assessHighValue.mockClear());

describe("post-commit balance-adjustment monitoring", () => {
  it("assesses a committed debit with its single-transaction amount", async () => {
    await assessBalanceAdjustmentAfterCommit({
      userId: "customer-1",
      direction: "DEBIT",
      amount: 600_000,
      simulated: false,
    });
    expect(assessHighValue).toHaveBeenCalledWith({ userId: "customer-1", singleNgn: 600_000 });
  });

  it("does not report credits or simulated adjustments as customer debits", async () => {
    await assessBalanceAdjustmentAfterCommit({
      userId: "customer-1",
      direction: "CREDIT",
      amount: 600_000,
      simulated: false,
    });
    await assessBalanceAdjustmentAfterCommit({
      userId: "customer-1",
      direction: "DEBIT",
      amount: 600_000,
      simulated: true,
    });
    expect(assessHighValue).not.toHaveBeenCalled();
  });
});

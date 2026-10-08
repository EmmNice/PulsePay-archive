import { describe, expect, it, vi } from "vitest";

import { submitBalanceAdjustment } from "../adminBalanceAdjustment";

const input = {
  userId: "customer-1",
  amount: 20_000,
  reason: "Correct a confirmed settlement mismatch",
  evidence: "Ticket PP-1042",
};

const jsonResponse = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

describe("balance adjustment submission", () => {
  it("stops after creating a pending request for Finance Admin", async () => {
    const request = vi.fn().mockResolvedValue(
      jsonResponse({ request: { id: 41 }, message: "Waiting for another administrator." }),
    );

    const result = await submitBalanceAdjustment({
      request,
      input,
      isSuperAdmin: false,
      idempotencyKey: "balance-intent-1",
    });

    expect(result).toEqual({ awaitingApproval: true, message: "Waiting for another administrator." });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(
      "POST",
      "/api/admin/balance-adjustments",
      input,
      { idempotencyKey: "balance-intent-1" },
    );
  });

  it("immediately self-approves the same audited request for Super Admin", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ request: { id: 42 } }))
      .mockResolvedValueOnce(
        jsonResponse({
          request: { id: 42, state: "EXECUTED", executedTransactionId: 9001 },
          simulated: false,
          override: true,
        }),
      );

    await expect(
      submitBalanceAdjustment({
        request,
        input,
        isSuperAdmin: true,
        idempotencyKey: "balance-intent-2",
      }),
    ).resolves.toEqual({ awaitingApproval: false, simulated: false, override: true });

    expect(request).toHaveBeenNthCalledWith(
      2,
      "POST",
      "/api/admin/balance-adjustments/42/approve",
      undefined,
      { idempotencyKey: "balance-intent-2:approve" },
    );
  });

  it("never reports a simulated test-account approval as real money movement", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ request: { id: 43 } }))
      .mockResolvedValueOnce(
        jsonResponse({ request: { id: 43, state: "EXECUTED" }, simulated: true, override: true }),
      );

    await expect(
      submitBalanceAdjustment({
        request,
        input,
        isSuperAdmin: true,
        idempotencyKey: "balance-intent-3",
      }),
    ).resolves.toEqual({ awaitingApproval: false, simulated: true, override: true });
  });

  it("refuses to claim success without an executed ledger transaction and override", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ request: { id: 44 } }))
      .mockResolvedValueOnce(
        jsonResponse({ request: { id: 44, state: "PENDING" }, simulated: false, override: false }),
      );

    await expect(
      submitBalanceAdjustment({
        request,
        input,
        isSuperAdmin: true,
        idempotencyKey: "balance-intent-4",
      }),
    ).rejects.toThrow(/did not confirm/);
  });

  it("reuses stable create and approval keys after a partial network failure", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ request: { id: 45 } }))
      .mockRejectedValueOnce(new Error("connection lost"))
      // Server idempotency replays the same created request on retry.
      .mockResolvedValueOnce(jsonResponse({ request: { id: 45 } }))
      .mockResolvedValueOnce(
        jsonResponse({
          request: { id: 45, state: "EXECUTED", executedTransactionId: 9002 },
          simulated: false,
          override: true,
        }),
      );

    const options = {
      request,
      input,
      isSuperAdmin: true,
      idempotencyKey: "balance-intent-5",
    };
    await expect(submitBalanceAdjustment(options)).rejects.toThrow("connection lost");
    await expect(submitBalanceAdjustment(options)).resolves.toMatchObject({
      awaitingApproval: false,
      simulated: false,
    });

    expect(request.mock.calls[0]?.[3]).toEqual({ idempotencyKey: "balance-intent-5" });
    expect(request.mock.calls[1]?.[3]).toEqual({ idempotencyKey: "balance-intent-5:approve" });
    expect(request.mock.calls[2]?.[3]).toEqual({ idempotencyKey: "balance-intent-5" });
    expect(request.mock.calls[3]?.[3]).toEqual({ idempotencyKey: "balance-intent-5:approve" });
  });
});

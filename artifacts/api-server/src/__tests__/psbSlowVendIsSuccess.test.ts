/**
 * A vend that takes 20 seconds and succeeds must be recorded as SUCCESS.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Why this needs its own test
 *
 * The 12-second deadline meant no successful 9PSB vend had ever been observed by this codebase. Every
 * one was aborted mid-flight, so the SUCCESS path through `deliverBill` was, in practice, dead code on
 * the sandbox — and the only outcomes anybody had seen were `pending` and `refunded`.
 *
 * Now that the vend is given 35 seconds, the success path runs for the first time. These tests pin
 * what it must do with each of the four verdicts actually measured against the sandbox, because
 * getting any of them wrong has a distinct and expensive failure mode:
 *
 *   success        -> completed + `delivered`. Recording a delivered top-up as `pending` would leave
 *                     the reconciler to "resolve" a transaction that is already finished, and the
 *                     customer staring at "in progress" for something they have received.
 *   pending        -> requery, then `pending` if still unresolved. NEVER refunded — the vend is live.
 *   300 / 400 etc. -> refund NOW. The provider reached a verdict; making the customer wait for a
 *                     reconciler sweep to get their money back is a choice, and the wrong one.
 *   timeout        -> `pending` + `indeterminate`. Never refunded, never rerouted.
 *
 * ## Measured verdicts these mirror
 *
 * All four are real responses from `http://102.216.128.75:9090` with the production credentials:
 *
 *   airtime      18.72s  responseCode 300  "Failure persisting transaction"   -> definitive failure
 *   airtime      18.95s  responseCode 200  "Airtime topup successful"         -> success
 *   data         18.04s  responseCode 200  "Data topup Successful"            -> success
 *   electricity  20.38s  responseCode 202  "Transaction in progress."         -> in progress
 *   cable        20.48s  responseCode 202  "Transaction in progress."         -> in progress
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const purchaseAirtime = vi.fn();
const purchaseData = vi.fn();
const getTopupStatus = vi.fn();

/** Rows written by `markTx`, so the ledger side can be asserted without a database. */
const marks: { txId: number; status: string; ref?: string }[] = [];
const refunds: { txId: number; amount: number }[] = [];

vi.mock("../psb-vas", () => ({
  psbVasEnabled: true,
  vasSandboxMode: () => true,
  toPsbNetworkName: (n: string) => n.trim().toUpperCase(),
  purchaseAirtime: (...a: unknown[]) => purchaseAirtime(...(a as [])),
  purchaseData: (...a: unknown[]) => purchaseData(...(a as [])),
  getTopupStatus: (...a: unknown[]) => getTopupStatus(...(a as [])),
  getBillerFields: vi.fn(),
  validateBillerInputs: vi.fn(),
  initiateBillsPayment: vi.fn(),
  getBillsPaymentStatus: vi.fn(),
  isVasTimeout: (e: unknown) => (e as { code?: string })?.code === "ETIMEDOUT",
  isVasDefinitiveFailure: (e: unknown) =>
    ["300", "400", "401", "403", "404"].includes(
      String((e as { providerResponseCode?: string })?.providerResponseCode),
    ),
  /*
   * Only `401`/`403` — the codes that mean the provider refused US rather than this customer's
   * request. Those report `unconfigured` so the chain can reach the next provider; see
   * psbProviderFaultFallsBack.test.ts. The `300` used below is deliberately NOT one of them, so
   * every expectation in this file is unaffected.
   */
  isVasProviderFault: (e: unknown) =>
    ["401", "403"].includes(String((e as { providerResponseCode?: string })?.providerResponseCode)),
  vasResponseCode: (e: unknown) => (e as { providerResponseCode?: string })?.providerResponseCode ?? "",
  psbVasDebitAccountConfigured: true,
}));

vi.mock("../db", () => ({
  db: {
    update: () => ({
      set: (v: Record<string, unknown>) => ({
        where: async () => {
          marks.push({ txId: -1, status: String(v.status), ref: v.gatewayTransactionReference as string });
        },
      }),
    }),
  },
  pool: {},
}));
vi.mock("../storage", () => ({
  storage: {
    creditWallet: async (_w: number, amount: number) => {
      refunds.push({ txId: -1, amount });
    },
  },
}));
vi.mock("../refundGuard", () => ({ isDuplicateRefund: () => false }));

const { deliverBill } = await import("../psb-bills.js");

function opts() {
  return {
    kind: "airtime" as const,
    transactionId: 4242,
    productKey: "AIRTEL",
    customerId: "09124455555",
    amount: 100,
    walletId: 7,
    refundAmount: 100,
    refundNote: "refund",
    needsValidation: false,
  };
}

beforeEach(() => {
  marks.length = 0;
  refunds.length = 0;
  purchaseAirtime.mockReset();
  purchaseData.mockReset();
  getTopupStatus.mockReset();
});

describe("a SLOW SUCCESSFUL vend", () => {
  it("is delivered, not pending", async () => {
    /*
     * THE assertion. This is the response the sandbox really sends after ~19 seconds, and until the
     * deadline was raised this codebase had never once seen it on that host.
     */
    purchaseAirtime.mockResolvedValue({
      status: "success",
      message: "Airtime topup successful",
      raw: { status: "success", responseCode: "200" },
    });

    const result = await deliverBill(opts());
    expect(result.status).toBe("delivered");
    expect(result.providerRef).toMatch(/^9PA\d{15}$/);
  });

  it("marks the ledger row completed, and does not refund", async () => {
    purchaseAirtime.mockResolvedValue({ status: "success", message: "ok", raw: {} });
    await deliverBill(opts());
    expect(marks.map((m) => m.status)).toContain("completed");
    expect(marks.map((m) => m.status)).not.toContain("processing");
    expect(refunds).toHaveLength(0);
  });

  it("does not requery a vend that already said success", async () => {
    /*
     * A requery after an explicit success is a wasted round trip on a provider whose reads are the
     * only fast thing about it — and it invites a second, contradictory answer for a settled fact.
     */
    purchaseAirtime.mockResolvedValue({ status: "success", message: "ok", raw: {} });
    await deliverBill(opts());
    expect(getTopupStatus).not.toHaveBeenCalled();
  });

  it("carries the same reference the requery would use", async () => {
    /*
     * `billReference` is deterministic, and 18 characters — which the sandbox requires (18-25; a
     * 16-char reference is rejected outright). The reconciler rebuilds it from the transaction id, so
     * a mismatch here would orphan the row.
     */
    purchaseAirtime.mockResolvedValue({ status: "success", message: "ok", raw: {} });
    const result = await deliverBill(opts());
    expect(result.providerRef).toBe("9PA000000000004242");
    expect(result.providerRef!.length).toBe(18);
  });

  it("does the same for a slow successful DATA vend", async () => {
    // Measured: 18.04s, responseCode 200, "Data topup Successful".
    purchaseData.mockResolvedValue({ status: "success", message: "Data topup Successful", raw: {} });
    const result = await deliverBill({ ...opts(), kind: "data", productKey: "AIRTEL:AIR-250MB-43" });
    expect(result.status).toBe("delivered");
    expect(refunds).toHaveLength(0);
  });
});

describe("an IN-PROGRESS vend", () => {
  it("requeries, and parks as pending when still unresolved", async () => {
    /*
     * What electricity and cable really return: HTTP 202, responseCode 202, "Transaction in
     * progress." Measured at 20.38s and 20.48s. The vend is LIVE, so it must never be refunded.
     */
    purchaseAirtime.mockResolvedValue({ status: "pending", message: "Transaction in progress.", raw: {} });
    getTopupStatus.mockResolvedValue({ status: "pending", description: "Transaction pending" });

    const result = await deliverBill(opts());
    expect(result.status).toBe("pending");
    expect(getTopupStatus).toHaveBeenCalled();
    expect(refunds).toHaveLength(0);
    expect(marks.map((m) => m.status)).toContain("processing");
  });

  it("is NOT flagged indeterminate — the provider answered", async () => {
    /*
     * The distinction the circuit breaker turns on. An accepted-but-unfinished vend means the provider
     * is working; only SILENCE means it is not. Flagging this would shun a healthy provider for being
     * asynchronous, which is exactly what electricity and cable always are.
     */
    purchaseAirtime.mockResolvedValue({ status: "pending", message: "in progress", raw: {} });
    getTopupStatus.mockResolvedValue({ status: "pending", description: "pending" });
    const result = await deliverBill(opts());
    expect(result.indeterminate).not.toBe(true);
  });

  it("becomes delivered when the requery confirms it", async () => {
    /*
     * Measured on the sandbox: a vend abandoned at 12s reported `pending` at t+4s and t+8s, then a
     * terminal verdict at t+12s. So the requery genuinely does resolve a transaction that finished
     * after the original request — this is that path.
     */
    purchaseAirtime.mockResolvedValue({ status: "pending", message: "in progress", raw: {} });
    getTopupStatus.mockResolvedValue({ status: "success", description: "Transaction success" });

    const result = await deliverBill(opts());
    expect(result.status).toBe("delivered");
    expect(marks.map((m) => m.status)).toContain("completed");
    expect(refunds).toHaveLength(0);
  });

  it("refunds when the requery reports a terminal failure", async () => {
    purchaseAirtime.mockResolvedValue({ status: "pending", message: "in progress", raw: {} });
    getTopupStatus.mockResolvedValue({ status: "failed", description: "Transaction failed" });

    const result = await deliverBill(opts());
    expect(result.status).toBe("refunded");
    expect(refunds).toHaveLength(1);
  });
});

describe("a DEFINITIVE failure", () => {
  it("refunds immediately without requerying", async () => {
    /*
     * Measured: airtime at 18.72s answered responseCode 300 "Failure persisting transaction". 300 is
     * in DEFINITIVE_FAILURE_CODES, so the provider has reached a verdict and nothing was vended.
     * Making the customer wait for a reconciler sweep to get their money back would be a choice, and
     * the wrong one.
     */
    const err: Error & { providerResponseCode?: string } = new Error("Failure persisting transaction");
    err.providerResponseCode = "300";
    purchaseAirtime.mockRejectedValue(err);

    const result = await deliverBill(opts());
    expect(result.status).toBe("refunded");
    expect(refunds).toHaveLength(1);
    expect(getTopupStatus).not.toHaveBeenCalled();
  });
});

describe("a TIMEOUT", () => {
  it("parks as pending AND flags indeterminate", async () => {
    /*
     * Should be rare now that the vend has 35s against a ~20s provider — but the classification still
     * has to be right, because it is what stops the breaker treating silence as health and what stops
     * the chain rerouting a live vend.
     */
    const err: Error & { code?: string } = new Error("9PSB VAS timeout");
    err.code = "ETIMEDOUT";
    purchaseAirtime.mockRejectedValue(err);
    getTopupStatus.mockResolvedValue({ status: "pending", description: "pending" });

    const result = await deliverBill(opts());
    expect(result.status).toBe("pending");
    expect(result.indeterminate).toBe(true);
    expect(refunds).toHaveLength(0);
  });

  it("still resolves to delivered if the requery catches the completion", async () => {
    /*
     * The measured case, end to end: we gave up, the provider finished anyway, and the requery tells
     * us the truth. No refund, no reroute, no duplicate.
     */
    const err: Error & { code?: string } = new Error("9PSB VAS timeout");
    err.code = "ETIMEDOUT";
    purchaseAirtime.mockRejectedValue(err);
    getTopupStatus.mockResolvedValue({ status: "success", description: "Transaction success" });

    const result = await deliverBill(opts());
    expect(result.status).toBe("delivered");
    expect(refunds).toHaveLength(0);
  });
});

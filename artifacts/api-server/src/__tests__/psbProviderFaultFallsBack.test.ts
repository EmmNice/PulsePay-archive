/**
 * A provider that refuses the CALLER must not consume the customer's purchase.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## The bug these pin
 *
 * Reported as: "9psb data and some TV or electricity is not working and which should fall back to
 * vtpass but its not happening".
 *
 * The routing was configured correctly — `PROVIDER_BILLS=psb,vtpass`, with VTpass credentials
 * present — so the chain existed. What stopped it was the interaction of two individually-correct
 * rules:
 *
 *   `dispatchBill` may only fall through on `unconfigured`, because `refunded` means the wallet has
 *   already been credited back and vending at a second provider would hand the product over free.
 *
 *   9PSB's `deliverBill` treated EVERY definitive rejection as `refunded` — including `401
 *   UNAUTHORIZED` and `403 FORBIDDEN`, which are not rejections of this customer's request at all.
 *   They are the provider refusing US: bad credentials, or a product this account may not sell.
 *
 * So a data, cable or electricity purchase was debited, refused by 9PSB, refunded, and VTpass — able
 * to vend the very same product — was never asked. Nothing was lost and nothing could be bought.
 *
 * ## The distinction being asserted
 *
 *   401 / 403  the provider refused the caller. Identical for every request until somebody changes
 *              the configuration, and decided BEFORE anything was vended. That is what
 *              `unconfigured` means, so the chain tries the next provider on the SAME request.
 *   300 / 400  can legitimately be about ONE customer — a wrong meter number, an unmapped bouquet.
 *              Still refunded immediately, and still terminal. Unchanged by this pass.
 *
 * The safety invariant is untouched: a provider that may have vended is never re-offered, and a
 * customer whose purchase reaches the end of the chain undelivered is still refunded by `deliverBill`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const purchaseAirtime = vi.fn();
const purchaseData = vi.fn();
const getTopupStatus = vi.fn();

/** Rows written by `markTx`, so the ledger side is observable without a database. */
const marks: { status: string; ref?: string }[] = [];
const refunds: { amount: number }[] = [];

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
  // The real predicate, mirrored: only the two codes that mean "we were refused".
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
          marks.push({ status: String(v.status), ref: v.gatewayTransactionReference as string });
        },
      }),
    }),
  },
  pool: {},
}));
vi.mock("../storage", () => ({
  storage: {
    creditWallet: async (_w: number, amount: number) => {
      refunds.push({ amount });
    },
  },
}));
vi.mock("../refundGuard", () => ({ isDuplicateRefund: () => false }));

const { deliverBill } = await import("../psb-bills.js");

/** A rejection shaped exactly like the one `vasRequest` throws. */
function vasError(responseCode: string, message = "refused") {
  const err: any = new Error(message);
  err.providerResponseCode = responseCode;
  return err;
}

function dataOpts() {
  return {
    kind: "data" as const,
    transactionId: 4242,
    productKey: "AIRTEL:AIR-250MB-43",
    customerId: "09124455555",
    amount: 250,
    walletId: 7,
    refundAmount: 250,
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

describe("a 401/403 from 9PSB reports unconfigured, so the chain reaches VTpass", () => {
  it.each(["401", "403"])("responseCode %s → unconfigured, and NO refund", async (code) => {
    purchaseData.mockRejectedValue(vasError(code, "Unauthorized"));

    const result = await deliverBill(dataOpts());

    /*
     * `unconfigured` is the ONLY status `dispatchBill` falls through on. Returning it here is what
     * lets the same request reach VTpass instead of ending at a refund.
     */
    expect(result.status).toBe("unconfigured");
    /*
     * And crucially the wallet is NOT credited back. The debit stands while the chain continues, so
     * whichever provider delivers is paid for by the money already taken. If nobody delivers,
     * `deliverBill` in bills.ts refunds on this very status — so the customer cannot end up
     * debited with nothing.
     */
    expect(refunds).toHaveLength(0);
  });

  it("does not park the row as processing — there is nothing in flight", async () => {
    purchaseData.mockRejectedValue(vasError("403"));
    await deliverBill(dataOpts());
    // A `processing` row would make the reconciler chase a vend that was never accepted, and would
    // also stop the next provider from claiming the transaction.
    expect(marks.map((m) => m.status)).not.toContain("processing");
    expect(marks.map((m) => m.status)).not.toContain("completed");
  });

  it("never requeries — a refusal of the caller is not a mystery to resolve", async () => {
    purchaseData.mockRejectedValue(vasError("401"));
    await deliverBill(dataOpts());
    expect(getTopupStatus).not.toHaveBeenCalled();
  });

  it("says which code it was, so the log explains the reroute", async () => {
    purchaseData.mockRejectedValue(vasError("403"));
    const result = await deliverBill(dataOpts());
    expect(result.message).toContain("403");
  });
});

describe("a customer-specific decline is still refunded, and still terminal", () => {
  /*
   * The other half of the distinction. Widening the fallback to cover these would be the dangerous
   * change: `300` can mean this one meter number is wrong, and rerouting everybody for that would
   * take a working provider out of service — while refunding is the correct answer for the customer
   * in front of us.
   */
  it.each(["300", "400", "404"])("responseCode %s → refunded, not unconfigured", async (code) => {
    purchaseData.mockRejectedValue(vasError(code, "Failure persisting transaction"));

    const result = await deliverBill(dataOpts());

    expect(result.status).toBe("refunded");
    expect(refunds).toHaveLength(1);
    expect(refunds[0]!.amount).toBe(250);
  });
});

describe("a parked pending is only a health signal when the provider said so", () => {
  /*
   * The second half of why nothing ever rerouted. The breaker scores `pending` as a SUCCESS unless it
   * is flagged `indeterminate` — and this deployment's status endpoint answers `"404"` for every
   * reference, so every parked vend looked like a healthy provider. The breaker never opened, and
   * 9PSB kept receiving every bill first.
   */
  it("flags indeterminate when the status endpoint gives no verdict", async () => {
    purchaseData.mockResolvedValue({ status: "pending", message: "Transaction in progress.", raw: {} });
    getTopupStatus.mockResolvedValue({ status: "404", description: "Transaction not found" });

    const result = await deliverBill(dataOpts());

    expect(result.status).toBe("pending");
    // Not a success signal: we never got an answer, which is silence wearing a different hat.
    expect(result.indeterminate).toBe(true);
    // Still never refunded — the vend may be live.
    expect(refunds).toHaveLength(0);
  });

  it("does NOT flag indeterminate when the provider states IN PROGRESS", async () => {
    /*
     * Electricity and cable are always asynchronous, so an accepted-but-unfinished vend is the
     * normal case. Flagging it would shun a provider for being correct.
     */
    purchaseData.mockResolvedValue({ status: "pending", message: "Transaction in progress.", raw: {} });
    getTopupStatus.mockResolvedValue({ status: "pending", description: "Transaction pending" });

    const result = await deliverBill(dataOpts());

    expect(result.status).toBe("pending");
    expect(result.indeterminate).not.toBe(true);
    expect(refunds).toHaveLength(0);
  });
});

describe("the electricity and cable branch carries the same guard", () => {
  /*
   * Asserted on the source because that branch needs a biller mapping, a field lookup and a
   * validation round trip to reach its vend, and none of that is what is under test here. What
   * matters is that the branch which handles TV and electricity checks for a caller-refusal BEFORE
   * it reaches the refund, in the same order as the topup branch.
   */
  const SRC = readFileSync(join(import.meta.dirname, "..", "psb-bills.ts"), "utf8");

  /** The two vend catch-blocks: the `{`-form. A third bare `if (…) return` lives in customer
   *  verification, which is a different question and deliberately excluded. */
  const faultChecks = () => [...SRC.matchAll(/if \(isVasProviderFault\(err\)\) \{/g)];
  const declineChecks = () => [...SRC.matchAll(/if \(isVasDefinitiveFailure\(err\)\) \{/g)];

  it("checks isVasProviderFault before isVasDefinitiveFailure, in both branches", () => {
    const faults = faultChecks();
    const declines = declineChecks();
    // One of each per vend branch: airtime/data, and electricity/cable.
    expect(faults).toHaveLength(2);
    expect(declines).toHaveLength(2);
    /*
     * Order matters, and this is the assertion worth having: `401` and `403` are ALSO in
     * DEFINITIVE_FAILURE_CODES, so if the decline check ran first it would refund and return —
     * terminal — and the fallback could never be reported no matter what the fault check said.
     */
    expect(faults[0]!.index).toBeLessThan(declines[0]!.index);
    expect(faults[1]!.index).toBeLessThan(declines[1]!.index);
  });

  it("returns unconfigured rather than calling doRefund on a caller refusal", () => {
    const declines = declineChecks();
    faultChecks().forEach((m, i) => {
      // Bounded by the decline check that follows it, so the block examined is exactly the
      // caller-refusal branch and not the refund branch after it.
      const block = SRC.slice(m.index!, declines[i]!.index!);
      expect(block).toContain('status: "unconfigured"');
      expect(block).not.toContain("doRefund");
    });
  });
});

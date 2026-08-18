import { describe, expect, it } from "vitest";
import {
  type CheckoutTransfer,
  type CheckoutView,
  amountToSend,
  checkoutPhase,
  hasTransferSurcharge,
  isExpired,
  pollDelayMs,
  shouldPoll,
  surchargeMinor,
} from "./checkout.js";

/** The canonical case: a ₦5,000 order quoted fee-inclusive at ₦5,102. */
const TRANSFER: CheckoutTransfer = {
  accountNumber: "7825036221",
  bankName: "Flutterwave MFB",
  accountName: "PulsePay Collect",
  amountToTransfer: 510_200,
  currency: "NGN",
  expiresAt: "2026-08-19T00:00:00Z",
};

function view(overrides: Partial<CheckoutView> = {}): CheckoutView {
  return {
    id: "pay_abc123",
    status: "pending",
    merchantName: "Ada's Store",
    amount: 500_000,
    currency: "NGN",
    description: "Order 1234",
    expiresAt: "2026-08-19T00:00:00Z",
    transfer: TRANSFER,
    ...overrides,
  };
}

describe("amountToSend — the figure the payer is told to transfer", () => {
  it("returns the FEE-INCLUSIVE transfer amount, not the order total", () => {
    /*
     * THE MOST IMPORTANT ASSERTION IN THIS APP.
     *
     * The provider matches the inflow against ₦5,102. Showing ₦5,000 produces an
     * underpayment that the provider auto-reverses: the merchant sees a failed collection and
     * the payer watches money leave and come back.
     */
    const checkout = view();
    expect(amountToSend(checkout)).toBe(510_200);
    expect(amountToSend(checkout)).not.toBe(checkout.amount);
  });

  it("returns null rather than falling back to the order total when there is no transfer", () => {
    // Falling back to `amount` here would be the underpayment bug with extra steps.
    expect(amountToSend(view({ transfer: null }))).toBeNull();
  });

  it("returns the transfer amount even when it happens to equal the order total", () => {
    // A static account carries no per-payment quote, so the two can legitimately match. The
    // value must still come from `transfer`, not from `amount`.
    const checkout = view({ transfer: { ...TRANSFER, amountToTransfer: 500_000 } });
    expect(amountToSend(checkout)).toBe(500_000);
  });
});

describe("the surcharge explanation", () => {
  it("detects that the payer is asked for more than the order total", () => {
    expect(hasTransferSurcharge(view())).toBe(true);
    expect(surchargeMinor(view())).toBe(10_200);
  });

  it("reports no surcharge when the figures match", () => {
    const checkout = view({ transfer: { ...TRANSFER, amountToTransfer: 500_000 } });
    expect(hasTransferSurcharge(checkout)).toBe(false);
    expect(surchargeMinor(checkout)).toBeNull();
  });

  it("reports no surcharge when there is nothing to pay", () => {
    expect(hasTransferSurcharge(view({ transfer: null }))).toBe(false);
    expect(surchargeMinor(view({ transfer: null }))).toBeNull();
  });
});

describe("checkoutPhase", () => {
  it("is awaiting_payment while open with instructions", () => {
    expect(checkoutPhase(view({ status: "pending" }))).toBe("awaiting_payment");
    expect(checkoutPhase(view({ status: "initialized" }))).toBe("awaiting_payment");
  });

  it("treats an open payment with NO instructions as closed", () => {
    // There is nowhere to send money, so showing a payable screen would be a dead end.
    expect(checkoutPhase(view({ status: "pending", transfer: null }))).toBe("closed");
  });

  it("has a distinct verifying phase for an unestablished outcome", () => {
    /*
     * `processing` must be neither "paid" nor "failed". The backend refuses to present an
     * unknown provider outcome as a failure — a 202 that never says "failed" — and telling
     * the payer it failed here would invite a second payment for the same order.
     */
    const phase = checkoutPhase(view({ status: "processing" }));
    expect(phase).toBe("verifying");
    expect(phase).not.toBe("failed");
    expect(phase).not.toBe("paid");
  });

  it("is paid only for succeeded", () => {
    expect(checkoutPhase(view({ status: "succeeded", transfer: null }))).toBe("paid");
  });

  it("is failed only for an actual failure", () => {
    expect(checkoutPhase(view({ status: "failed", transfer: null }))).toBe("failed");
  });

  it("is closed for expiry, cancellation and abandonment — not failed", () => {
    // Nobody's money moved and nothing went wrong; "failed" would imply an incident.
    for (const status of ["expired", "cancelled", "abandoned"]) {
      expect(checkoutPhase(view({ status, transfer: null })), status).toBe("closed");
    }
  });

  it("fails CLOSED for an unrecognised status", () => {
    // A status this app has never seen must never render as payable: the worst outcome should
    // be a payer who refreshes, not one who transfers into a void.
    expect(checkoutPhase(view({ status: "some_new_state" }))).toBe("closed");
  });
});

describe("shouldPoll", () => {
  it("polls only while an outcome is still possible", () => {
    expect(shouldPoll("awaiting_payment")).toBe(true);
    expect(shouldPoll("verifying")).toBe(true);
  });

  it("stops once terminal, so an abandoned tab cannot hammer the API forever", () => {
    for (const phase of ["paid", "closed", "failed"] as const) {
      expect(shouldPoll(phase), phase).toBe(false);
    }
  });
});

describe("pollDelayMs", () => {
  it("polls fastest while verifying, because that resolves in seconds", () => {
    expect(pollDelayMs("verifying", 0)).toBe(3_000);
    expect(pollDelayMs("verifying", 10 * 60_000)).toBe(3_000);
  });

  it("backs off as the wait for a transfer lengthens", () => {
    // A bank transfer can take minutes; a fixed 3s poll for ten minutes is 200 wasted calls.
    expect(pollDelayMs("awaiting_payment", 0)).toBe(5_000);
    expect(pollDelayMs("awaiting_payment", 90_000)).toBe(10_000);
    expect(pollDelayMs("awaiting_payment", 10 * 60_000)).toBe(20_000);
  });

  it("never returns a delay short enough to be a hot loop", () => {
    for (const elapsed of [0, 1_000, 60_000, 600_000]) {
      expect(pollDelayMs("awaiting_payment", elapsed)).toBeGreaterThanOrEqual(3_000);
      expect(pollDelayMs("verifying", elapsed)).toBeGreaterThanOrEqual(3_000);
    }
  });
});

describe("isExpired", () => {
  it("prefers the transfer's own expiry, which is the one that stops working", () => {
    const checkout = view({
      expiresAt: "2030-01-01T00:00:00Z",
      transfer: { ...TRANSFER, expiresAt: "2026-08-18T00:00:00Z" },
    });
    expect(isExpired(checkout, new Date("2026-08-18T12:00:00Z"))).toBe(true);
  });

  it("falls back to the payment's expiry when the transfer carries none", () => {
    const checkout = view({
      expiresAt: "2026-08-18T00:00:00Z",
      transfer: { ...TRANSFER, expiresAt: null },
    });
    expect(isExpired(checkout, new Date("2026-08-18T12:00:00Z"))).toBe(true);
    expect(isExpired(checkout, new Date("2026-08-17T12:00:00Z"))).toBe(false);
  });

  it("is not expired when no expiry is set at all", () => {
    const checkout = view({ expiresAt: null, transfer: { ...TRANSFER, expiresAt: null } });
    expect(isExpired(checkout, new Date())).toBe(false);
  });

  it("treats an unparseable expiry as not expired rather than locking the payer out", () => {
    const checkout = view({ transfer: { ...TRANSFER, expiresAt: "not-a-date" } });
    expect(isExpired(checkout, new Date())).toBe(false);
  });
});

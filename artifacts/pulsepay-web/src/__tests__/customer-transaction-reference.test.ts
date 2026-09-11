import { describe, expect, it } from "vitest";
import { customerTransactionReference } from "@/lib/customerTransactionReference";

const WALLET_REFERENCE = "123e4567-e89b-12d3-a456-426614174000";

describe("customer transaction references", () => {
  it("uses a valid opaque bank-transfer public reference", () => {
    expect(customerTransactionReference({
      type: "bank_transfer",
      gatewayTransactionReference: "PP0123456789AB",
      walletTransactionReference: WALLET_REFERENCE,
    })).toBe("PP0123456789AB");
  });

  it.each([
    "PP-XFER-42",
    "PSB-SESSION-90210",
    "PPIO1234567890",
    "PP0123456789ABC",
    "pp0123456789ab",
    null,
  ])("fails closed to the wallet UUID for unsafe bank-transfer value %s", (candidate) => {
    expect(customerTransactionReference({
      type: "bank_transfer",
      gatewayTransactionReference: candidate,
      walletTransactionReference: WALLET_REFERENCE,
    })).toBe(WALLET_REFERENCE);
  });

  it("returns null rather than leaking a private join when no wallet fallback exists", () => {
    expect(customerTransactionReference({
      type: "bank_transfer",
      gatewayTransactionReference: "PP-XFER-42",
      walletTransactionReference: null,
    })).toBeNull();
  });

  it("keeps non-bank transactions on their wallet reference", () => {
    expect(customerTransactionReference({
      type: "airtime",
      gatewayTransactionReference: "provider-ref",
      walletTransactionReference: WALLET_REFERENCE,
    })).toBe(WALLET_REFERENCE);
  });
});

/**
 * The dedicated 9PSB tier-2 → tier-3 upgrade adapter.
 * ═════════════════════════════════════════════════════════════════════════════════════
 *
 * 9PSB confirmed a SEPARATE endpoint for a tier-2 wallet moving to tier 3
 * (`walletUpgrade-tier3-base64`), taking only account/BVN/NIN/proof-of-address. This pins the
 * three guards that keep a bad request from becoming an opaque provider rejection, and the one
 * property that matters most: a submit response is an ACKNOWLEDGEMENT, never a completed tier 3.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const calls: Array<Record<string, unknown>> = [];
const stub = vi.hoisted(() => ({ response: null as unknown }));

vi.mock("../../../psb-waas.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    walletUpgradeTier3Base64: async (params: Record<string, unknown>) => {
      calls.push(params);
      return stub.response;
    },
  };
});

const { PsbAdapter } = await import("../PsbAdapter.js");

const VALID = {
  accountNumber: "1100090640",
  bvn: "22200000000",
  nin: "12345678901",
  proofOfAddressVerification: "dGVzdC1wcm9vZg==", // small base64
};

beforeEach(() => {
  calls.length = 0;
  stub.response = { status: "SUCCESS", message: "submitted", data: { message: "Pending" } };
});

describe("PsbAdapter.upgradeWalletToTier3", () => {
  const adapter = new PsbAdapter();

  it("calls the DEDICATED tier-3 endpoint with exactly the four fields it takes", async () => {
    await adapter.upgradeWalletToTier3(VALID);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      accountNumber: VALID.accountNumber,
      bvn: VALID.bvn,
      nin: VALID.nin,
      proofOfAddressVerification: VALID.proofOfAddressVerification,
    });
  });

  it("maps an ACCEPTED-but-pending submit to PENDING — never SUCCESS", async () => {
    // 9PSB's acknowledgement of a tier-3 request reads SUCCESS at the envelope while the upgrade
    // itself is Pending. Granting tier 3 on that would be a tier the bank never approved.
    stub.response = { status: "SUCCESS", message: "submitted", data: { message: "Your request is now under review" } };
    const r = await adapter.upgradeWalletToTier3(VALID);
    expect(r.status).toBe("PENDING");
    expect(r.tier).toBe("3");
  });

  it("maps an explicit completion to SUCCESS", async () => {
    stub.response = { status: "SUCCESS", data: { message: "Account upgraded to tier3" } };
    expect((await adapter.upgradeWalletToTier3(VALID)).status).toBe("SUCCESS");
  });

  it("maps a provider FAILED envelope to FAILED", async () => {
    stub.response = { status: "FAILED", message: "no" };
    expect((await adapter.upgradeWalletToTier3(VALID)).status).toBe("FAILED");
  });

  it("refuses locally when the proof of address is missing — no provider call", async () => {
    const r = await adapter.upgradeWalletToTier3({ ...VALID, proofOfAddressVerification: "" });
    expect(r.status).toBe("FAILED");
    expect((r.meta as any)?.missing).toContain("proofOfAddressVerification");
    expect(calls).toHaveLength(0);
  });

  it("refuses a proof of address over 9PSB's base64 ceiling — no provider call", async () => {
    const huge = "a".repeat(100_001);
    const r = await adapter.upgradeWalletToTier3({ ...VALID, proofOfAddressVerification: huge });
    expect(r.status).toBe("FAILED");
    expect(r.message).toMatch(/base64 limit/i);
    expect(calls).toHaveLength(0);
  });

  it("refuses a malformed NIN — no provider call", async () => {
    const r = await adapter.upgradeWalletToTier3({ ...VALID, nin: "123" });
    expect(r.status).toBe("FAILED");
    expect((r.meta as any)?.field).toBe("nin");
    expect(calls).toHaveLength(0);
  });
});

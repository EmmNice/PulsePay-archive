import { describe, it, expect, beforeEach, vi } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const walletUpgrade = vi.fn();
vi.mock("../../psb-waas", () => ({
  walletUpgrade: (...args: unknown[]) => walletUpgrade(...args),
}));

const { PsbAdapter } = await import("../adapters/PsbAdapter");
const { KYC_ID_TYPES } = await import("../../kyc-id-types.js");

function documents(overrides: Record<string, unknown> = {}) {
  return {
    userPhoto: "base64-photo",
    idType: "1",
    idNumber: "87430219563",
    idIssueDate: "2019-05-20",
    idCardFront: "base64-front",
    idCardBack: "base64-back",
    houseNumber: "6",
    streetName: "Commercial Street",
    state: "Kaduna",
    city: "Kaduna",
    localGovernment: "Kaduna North",
    pep: "NO",
    customerSignature: "base64-signature",
    utilityBill: "base64-bill",
    nearestLandmark: "Central Market",
    ...overrides,
  };
}

function upgrade(docs: Record<string, unknown>, tier: "2" | "3" = "2") {
  return new PsbAdapter().upgradeWalletTier({
    accountNumber: "1100062801",
    bvn: "22223111111",
    nin: "87430219563",
    accountName: "Ada Obi",
    phoneNumber: "08010000000",
    tier,
    email: "ada@example.com",
    documents: docs as any,
  });
}

beforeEach(() => {
  walletUpgrade.mockReset();
  walletUpgrade.mockResolvedValue({ status: "SUCCESS", responseCode: "00", message: "ok", data: {} });
});

describe("idType is the documented numeric code, not a label", () => {
  it.each(Object.values(KYC_ID_TYPES).map((t) => [t.code, t.label] as const))(
    "accepts %s (%s)",
    async (code) => {
      const res = await upgrade(documents({ idType: code, idExpiryDate: "2030-01-01" }));
      expect(res.status).not.toBe("FAILED");
      expect(walletUpgrade).toHaveBeenCalledOnce();
      expect(walletUpgrade.mock.calls[0]![0]).toMatchObject({ idType: code });
      expect(typeof (walletUpgrade.mock.calls[0]![0] as any).idType).toBe("string");
    },
  );

  it.each(["NIN", "NATIONAL_ID", "National ID", "nin", "NIN Slip", "Voters Card", "0", "5", ""])(
    "rejects the plausible-but-wrong value %j before contacting the provider",
    async (bad) => {
      const res = await upgrade(documents({ idType: bad }));
      expect(res.status).toBe("FAILED");
      expect(res.message).toContain("idType");
      expect(res.message).toContain("National ID (NIN)");
      expect(walletUpgrade).not.toHaveBeenCalled();
    },
  );

  it("defaults to NIN when the caller sends nothing", async () => {
    const docs = documents();
    delete (docs as any).idType;
    const res = await upgrade(docs);
    expect(res.status).not.toBe("FAILED");
    expect(walletUpgrade.mock.calls[0]![0]).toMatchObject({ idType: "1" });
  });

  it("reports the received value so a bad caller is diagnosable", async () => {
    const res = await upgrade(documents({ idType: "NATIONAL_ID" }));
    expect((res.meta as any)?.received).toBe("NATIONAL_ID");
    expect((res.meta as any)?.allowed).toEqual(["1", "2", "3", "4"]);
  });
});

describe("conditional requirements from the same section", () => {
  it("does not demand an expiry date for a NIN, which never expires", async () => {
    const docs = documents();
    delete (docs as any).idExpiryDate;
    const res = await upgrade(docs);
    expect(res.status).not.toBe("FAILED");
  });

  it("demands an expiry date for every other id type", async () => {
    for (const idType of ["2", "3", "4"]) {
      const docs = documents({ idType });
      delete (docs as any).idExpiryDate;
      const res = await upgrade(docs);
      expect(res.status, `idType ${idType}`).toBe("FAILED");
      expect(res.message).toContain("idExpiryDate");
    }
  });

  it("requires the back of the ID card", async () => {
    const docs = documents();
    delete (docs as any).idCardBack;
    const res = await upgrade(docs);
    expect(res.status).toBe("FAILED");
    expect(res.message).toContain("idCardBack");
  });

  it("requires proof of address for Tier 3 but not Tier 2", async () => {
    const docs = documents();
    expect((await upgrade(docs, "2")).status).not.toBe("FAILED");

    walletUpgrade.mockClear();
    const t3 = await upgrade(docs, "3");
    expect(t3.status).toBe("FAILED");
    expect(t3.message).toContain("proofOfAddressVerification");
  });

  it("lists every missing field at once rather than one per round trip", async () => {
    const res = await upgrade({ idType: "1" });
    expect(res.status).toBe("FAILED");
    for (const field of ["userPhoto", "idNumber", "idCardFront", "idCardBack", "utilityBill"]) {
      expect(res.message).toContain(field);
    }
  });
});

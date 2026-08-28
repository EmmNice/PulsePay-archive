/**
 * 9PSB Tier 2/3 upgrade payload validation.
 *
 * WHY THIS EXISTS
 *
 * Tier 2 upgrades were rejected by 9PSB for weeks with no usable reason, and the
 * cause was a vocabulary nobody had written down. `idType` is a NUMERIC CODE, not
 * a label — WaaS v3.1 §6a settles it as 1/2/3/4 with 1 = National ID (NIN) — but
 * the adapter passed `documents.idType` straight through, so the value was
 * whatever the caller happened to send. Every plausible label ("NIN",
 * "NATIONAL_ID", "National ID", "NIN Slip") is invalid, and the provider answers
 * with a generic parameter error that does not name the field, so the failure was
 * indistinguishable from a dozen other causes.
 *
 * These tests pin the vocabulary and the two conditional-requirement rules that
 * the same section defines, so the next person does not rediscover them by
 * guessing against a sandbox.
 *
 * The adapter is tested without network: every case here is rejected locally
 * before a request is built, which is the point — local validation is what turns
 * a provider rejection into a message naming the field.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

// The adapter's transport. Never reached by the validation cases below; stubbed so
// an accidental call is visible rather than a live request.
const walletUpgrade = vi.fn();
vi.mock("../../psb-waas", () => ({
  walletUpgrade: (...args: unknown[]) => walletUpgrade(...args),
}));

const { PsbAdapter } = await import("../adapters/PsbAdapter");
// The shared id-type vocabulary the adapter validates against. Imported so the
// cases below are derived from it rather than duplicating it a third time.
const { KYC_ID_TYPES } = await import("../../kyc-id-types.js");

/** A complete, valid document set for a NIN-based Tier 2 upgrade. */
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
  /*
   * Cases are derived from KYC_ID_TYPES — the module the adapter now imports —
   * rather than hardcoded here. That makes this a genuine cross-module check: add a
   * code to the shared table and this immediately drives the real adapter with it,
   * so a table the adapter does not actually honour fails here instead of at the
   * provider. Previously the four codes were written out in three places (this
   * file, kyc-id-types.ts, and a private map inside PsbAdapter).
   */
  it.each(Object.values(KYC_ID_TYPES).map((t) => [t.code, t.label] as const))(
    "accepts %s (%s)",
    async (code) => {
      const res = await upgrade(documents({ idType: code, idExpiryDate: "2030-01-01" }));
      expect(res.status).not.toBe("FAILED");
      expect(walletUpgrade).toHaveBeenCalledOnce();
      // 9PSB type this field as a String, so the code must arrive as "1", not 1.
      expect(walletUpgrade.mock.calls[0]![0]).toMatchObject({ idType: code });
      expect(typeof (walletUpgrade.mock.calls[0]![0] as any).idType).toBe("string");
    },
  );

  it.each(["NIN", "NATIONAL_ID", "National ID", "nin", "NIN Slip", "Voters Card", "0", "5", ""])(
    "rejects the plausible-but-wrong value %j before contacting the provider",
    async (bad) => {
      const res = await upgrade(documents({ idType: bad }));
      expect(res.status).toBe("FAILED");
      // The message must name the field and list what is allowed, which is the
      // whole difference from a provider rejection.
      expect(res.message).toContain("idType");
      expect(res.message).toContain("National ID (NIN)");
      expect(walletUpgrade).not.toHaveBeenCalled();
    },
  );

  it("defaults to NIN when the caller sends nothing", async () => {
    // NIN is what 9PSB recommends and what our KYC flow already collects, so an
    // absent value should not be an error.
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
    // "Mandatory, Optional for NIN" (§6a). Omitting it for a licence or passport
    // guarantees a provider rejection.
    for (const idType of ["2", "3", "4"]) {
      const docs = documents({ idType });
      delete (docs as any).idExpiryDate;
      const res = await upgrade(docs);
      expect(res.status, `idType ${idType}`).toBe("FAILED");
      expect(res.message).toContain("idExpiryDate");
    }
  });

  it("requires the back of the ID card", async () => {
    // §6a lists idCardBack as Mandatory for the JSON endpoint; it is Optional only
    // on the multipart variant §6b. It was missing from the local check, so a
    // request passed our validation and was then rejected by 9PSB.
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

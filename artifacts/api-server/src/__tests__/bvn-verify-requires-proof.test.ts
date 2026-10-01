/*
 * "I skipped the selfie, tapped Verify, and landed on the dashboard with an account number."
 *
 * Drives PsbAdapter.verifyBvn against a stubbed 9PSB client: whatever 9PSB answers, a request
 * without a selfie must come back PENDING (enter the code) and never `verified`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const answer: { value: any } = { value: null };
const calls: any[] = [];
vi.mock("../psb-waas.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    identityInitiate: vi.fn(async (p: any) => {
      calls.push(p);
      return answer.value;
    }),
  };
});

const { PsbAdapter } = await import("../payment/adapters/PsbAdapter.js");
const adapter = new PsbAdapter();
const identity = { validated: true, identityNo: "22500555555", type: "BVN", firstName: "EMEKA", lastName: "C", dateOfBirth: "2002-12-22", gender: "Male" };
const base = { bvn: "22500555555", name: "Emeka C", dateOfBirth: "2002-12-22", mobileNo: "08155888235", transactionRef: "PBtest" };

beforeEach(() => {
  calls.length = 0;
});

describe("PsbAdapter.verifyBvn", () => {
  it("no selfie: asks 9PSB for an OTP, and a SUCCESS still means 'enter the code'", async () => {
    answer.value = { status: "SUCCESS", responseCode: "00", message: "ok", identityData: identity };
    const result = await adapter.verifyBvn(base);
    expect(calls[0].type).toBe("OTP");
    expect(result.verified).toBe(false);
    expect(result.status).toBe("PENDING");
  });

  it("no selfie, normal answer: PENDING with the code sent", async () => {
    answer.value = { status: "PENDING", responseCode: "01", message: "OTP sent", transactionRef: "X1", maskedPhone: "081****235" };
    const result = await adapter.verifyBvn(base);
    expect(result.verified).toBe(false);
    expect(result.status).toBe("PENDING");
  });

  it("selfie matched: verified", async () => {
    answer.value = { status: "SUCCESS", responseCode: "00", message: "ok", identityData: identity };
    const result = await adapter.verifyBvn({ ...base, image: "aGVsbG8=" });
    expect(calls[0].type).toBe("FACIAL");
    expect(result.verified).toBe(true);
  });

  it("selfie with no explicit match flag: not verified", async () => {
    answer.value = { status: "SUCCESS", responseCode: "00", message: "ok", identityData: { ...identity, validated: undefined } };
    const result = await adapter.verifyBvn({ ...base, image: "aGVsbG8=" });
    expect(result.verified).toBe(false);
    expect(result.status).toBe("FAILED");
  });

  it("selfie did not match: not verified", async () => {
    answer.value = { status: "SUCCESS", responseCode: "00", message: "ok", identityData: { ...identity, validated: false } };
    const result = await adapter.verifyBvn({ ...base, image: "aGVsbG8=" });
    expect(result.verified).toBe(false);
  });
});

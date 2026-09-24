import { describe, it, expect, vi, beforeAll, afterEach } from "vitest";

process.env.PSB_BASE_URL = "http://psb.test";
process.env.PSB_WAAS_USERNAME = "u";
process.env.PSB_WAAS_PASSWORD = "p";
process.env.PSB_WAAS_CLIENT_ID = "c";
process.env.PSB_WAAS_CLIENT_SECRET = "s";

let extractAccountName: (payload: unknown) => string;
let verifyOtherBankAccount: (accountNumber: string, bankCode: string) => Promise<{
  accountName: string;
  accountNumber: string;
  bankCode: string;
}>;

beforeAll(async () => {
  ({ extractAccountName, verifyOtherBankAccount } = await import("../psb-waas"));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("extractAccountName — every shape a name may arrive in", () => {
  it.each([
    [
      "customer.account.name — mirrors the request body",
      { customer: { account: { name: "ADEBAYO O TUNDE", number: "9041572827", bank: "100004" } } },
      "ADEBAYO O TUNDE",
    ],
    ["accountName at the top level", { accountName: "NGOZI EZE" }, "NGOZI EZE"],
    ["a bare name", { name: "MUSA BELLO" }, "MUSA BELLO"],
    ["account.name", { account: { name: "CHIOMA N" } }, "CHIOMA N"],
    ["snake_case account_name", { account_name: "IBRAHIM SANI" }, "IBRAHIM SANI"],
    ["beneficiaryName", { beneficiaryName: "FUNKE A" }, "FUNKE A"],
    [
      "an unpredicted nesting",
      { result: { beneficiary: { accountName: "TOLU ADE" } } },
      "TOLU ADE",
    ],
  ])("resolves %s", (_label, payload, expected) => {
    expect(extractAccountName(payload)).toBe(expected);
  });

  it("never passes the bank's own name off as the account holder's", () => {
    expect(extractAccountName({ bank: { name: "Paycom(opay)", code: "100004" } })).toBe("");
    expect(extractAccountName({ bankName: "Paycom(opay)" })).toBe("");
  });

  it("never passes the account number off as a name", () => {
    expect(extractAccountName({ customer: { account: { name: "9041572827" } } })).toBe("");
    expect(extractAccountName({ accountName: "0000000000" })).toBe("");
  });

  it.each([
    ["an empty object", {}],
    ["a blank string", { accountName: "   " }],
    ["a single character", { accountName: "A" }],
    ["null", null],
    ["undefined", undefined],
  ])("reports no name for %s", (_label, payload) => {
    expect(extractAccountName(payload)).toBe("");
  });
});

function stubProvider(enquiryData: unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (String(url).includes("/authenticate")) {
        return new Response(JSON.stringify({ accessToken: "tok", expiresIn: 3600 }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ status: "SUCCESS", responseCode: "00", message: "ok", data: enquiryData }),
        { status: 200 },
      );
    }),
  );
}

describe("verifyOtherBankAccount — a blank name is never a result", () => {
  it("returns the name when the provider nests it under customer.account.name", async () => {
    stubProvider({
      customer: { account: { name: "ADEBAYO O TUNDE", number: "9041572827", bank: "100004" } },
    });
    const result = await verifyOtherBankAccount("9041572827", "100004");
    expect(result.accountName).toBe("ADEBAYO O TUNDE");
    expect(result.accountNumber).toBe("9041572827");
  });

  it("still returns the name for the flat shape that already worked", async () => {
    stubProvider({ accountName: "NGOZI EZE", accountNumber: "9041572827" });
    await expect(verifyOtherBankAccount("9041572827", "100004")).resolves.toMatchObject({
      accountName: "NGOZI EZE",
    });
  });

  it("throws rather than returning a blank name when the payload contains none", async () => {
    stubProvider({ someUnexpectedField: true });
    await expect(verifyOtherBankAccount("9041572827", "100004")).rejects.toMatchObject({
      code: "NAME_ENQUIRY_EMPTY",
    });
  });

  it("throws when the only name in the payload is the bank's", async () => {
    stubProvider({ bank: { name: "Paycom(opay)", code: "100004" } });
    await expect(verifyOtherBankAccount("9041572827", "100004")).rejects.toMatchObject({
      code: "NAME_ENQUIRY_EMPTY",
    });
  });

  it("logs the unrecognised payload's key structure, and none of its values", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    stubProvider({ customer: { account: { holder: "CONFIDENTIAL NAME", number: "9041572827" } } });

    await expect(verifyOtherBankAccount("9041572827", "100004")).rejects.toThrow();

    const logged = spy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logged).toContain("payload shape:");
    expect(logged).toContain("customer");
    expect(logged).toContain("holder");
    expect(logged).not.toContain("CONFIDENTIAL NAME");
    expect(logged).not.toContain("9041572827");
    spy.mockRestore();
  });
});

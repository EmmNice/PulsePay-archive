import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.PSB_BASE_URL ??= "https://sandbox.example.invalid";
process.env.PSB_WAAS_USERNAME ??= "test-user";
process.env.PSB_WAAS_PASSWORD ??= "test-pass";
process.env.PSB_WAAS_CLIENT_ID ??= "test-client";
process.env.PSB_WAAS_CLIENT_SECRET ??= "test-secret";

const calls: { url: string; body: any }[] = [];
let respond: (url: string) => any;

beforeEach(() => {
  calls.length = 0;
  respond = () => ({ responseCode: "00", message: "success", data: {} });
  vi.stubGlobal("fetch", async (input: any, init?: any) => {
    const url = String(typeof input === "string" ? input : input?.url ?? input);
    let body: any;
    try {
      body = init?.body ? JSON.parse(String(init.body)) : undefined;
    } catch {
      body = String(init?.body ?? "");
    }
    if (/authenticate|token/i.test(url)) {
      return new Response(
        JSON.stringify({ accessToken: "stub-token", access_token: "stub-token", expiresIn: 3600 }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    calls.push({ url, body });
    return new Response(JSON.stringify(respond(url)), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

const waas = await import("../psb-waas.js");

function endpointHit(): string {
  const hit = calls.find((c) => /enquiry/i.test(c.url));
  return hit ? hit.url.replace(/^.*\/api\/v1\//, "") : "none";
}

describe("routing: which 9PSB endpoint answers a name enquiry", () => {
  it("sends 9PSB's own bank code to wallet_enquiry, with no bank field", async () => {
    respond = () => ({
      responseCode: "00",
      data: { name: "ADA CHIOMA OBI", number: "1100072516", isSuccessful: true },
    });

    const r = await waas.resolveBankAccountName("1100072516", "120001");

    expect(endpointHit()).toBe("wallet_enquiry");
    const call = calls.find((c) => /wallet_enquiry/.test(c.url))!;
    expect(call.body).toEqual({ accountNo: "1100072516" });
    expect(r.accountName).toBe("ADA CHIOMA OBI");
    expect(r.bankCode).toBe("120001");
  });

  it("sends every other bank code to other_banks_enquiry, in the inter-bank body shape", async () => {
    respond = () => ({
      responseCode: "00",
      data: { customer: { account: { name: "MUSA BELLO", number: "9041572827" } } },
    });

    const r = await waas.resolveBankAccountName("9041572827", "100004");

    expect(endpointHit()).toBe("other_banks_enquiry");
    const call = calls.find((c) => /other_banks_enquiry/.test(c.url))!;
    expect(call.body).toEqual({
      customer: { account: { bank: "100004", number: "9041572827" } },
    });
    expect(r.accountName).toBe("MUSA BELLO");
  });

  it("treats a padded or whitespace-wrapped 120001 from a client as 9PSB", async () => {
    respond = () => ({ responseCode: "00", data: { name: "ADA OBI", isSuccessful: true } });
    await waas.resolveBankAccountName("1100072516", " 120001 ");
    expect(endpointHit()).toBe("wallet_enquiry");

    expect(waas.isPsbBankCode("120001")).toBe(true);
    expect(waas.isPsbBankCode(" 120001 ")).toBe(true);
    expect(waas.isPsbBankCode("100004")).toBe(false);
    expect(waas.isPsbBankCode(null)).toBe(false);
    expect(waas.isPsbBankCode(undefined)).toBe(false);
  });
});

describe("a 9PSB enquiry that finds nothing is a failure, not a blank confirmation", () => {
  it("throws NAME_ENQUIRY_EMPTY when the wallet does not exist", async () => {
    respond = () => ({ responseCode: "51", message: "Wallet not found", data: { isSuccessful: false } });

    await expect(waas.resolveBankAccountName("1100000000", "120001")).rejects.toMatchObject({
      code: "NAME_ENQUIRY_EMPTY",
    });
  });

  it("throws when the wallet exists but carries no usable name", async () => {
    respond = () => ({ responseCode: "00", data: { name: "", isSuccessful: true } });
    await expect(waas.resolveBankAccountName("1100072516", "120001")).rejects.toMatchObject({
      code: "NAME_ENQUIRY_EMPTY",
    });
  });

  it("never presents an echoed account number as the account holder's name", async () => {
    respond = () => ({ responseCode: "00", data: { name: "1100072516", isSuccessful: true } });
    await expect(waas.resolveBankAccountName("1100072516", "120001")).rejects.toMatchObject({
      code: "NAME_ENQUIRY_EMPTY",
    });
  });

  it("falls back to firstName + lastName when the name field is absent", async () => {
    respond = () => ({
      responseCode: "00",
      data: { firstName: "ADA", lastName: "OBI", isSuccessful: true, number: "1100072516" },
    });
    const r = await waas.resolveBankAccountName("1100072516", "120001");
    expect(r.accountName).toBe("ADA OBI");
  });
});

describe("a third party's financial data does not leave the provider module", () => {
  it("returns only the name, number and bank code — never the balance, BVN, email or phone", async () => {
    respond = () => ({
      responseCode: "00",
      data: {
        name: "ADA CHIOMA OBI",
        number: "1100072516",
        isSuccessful: true,
        bvn: "22222222222",
        email: "ada@example.com",
        phoneNo: "08030000000",
        tier: "2",
        ledgerBalance: 450000,
        availableBalance: 450000,
        freezeStatus: "NO",
      },
    });

    const r = await waas.resolveBankAccountName("1100072516", "120001");

    expect(Object.keys(r).sort()).toEqual(["accountName", "accountNumber", "bankCode"]);
    const serialised = JSON.stringify(r);
    expect(serialised).not.toContain("22222222222");
    expect(serialised).not.toContain("ada@example.com");
    expect(serialised).not.toContain("08030000000");
    expect(serialised).not.toContain("450000");
  });
});

describe("both seams route through the same decision", () => {
  it("psb-transfers.verifyBankAccount uses resolveBankAccountName", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const src = (rel: string) =>
      fs.readFileSync(path.resolve(__dirname, "..", rel), "utf8");

    expect(src("psb-transfers.ts")).toContain("waas.resolveBankAccountName(accountNumber, bankCode)");
    expect(src("payment/adapters/PsbAdapter.ts")).toContain(
      "psb.resolveBankAccountName(accountNumber, bankCode)",
    );

    for (const f of ["psb-transfers.ts", "payment/adapters/PsbAdapter.ts"]) {
      const live = src(f).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
      expect(live).not.toContain("verifyOtherBankAccount(");
    }
  });
});

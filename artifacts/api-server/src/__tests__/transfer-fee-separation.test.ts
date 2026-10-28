import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.PSB_BASE_URL ??= "https://sandbox.example.invalid";
process.env.PSB_WAAS_USERNAME ??= "test-user";
process.env.PSB_WAAS_PASSWORD ??= "test-pass";
process.env.PSB_WAAS_CLIENT_ID ??= "test-client";
process.env.PSB_WAAS_CLIENT_SECRET ??= "test-secret";

const SRC = path.resolve(__dirname, "..");
const ROUTES = fs.readFileSync(path.join(SRC, "routes", "routes.ts"), "utf8");
const PRICING = fs.readFileSync(path.join(SRC, "pricing.ts"), "utf8");
const FEES = fs.readFileSync(path.join(SRC, "fees.ts"), "utf8");

const codeOnly = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");

const ROUTES_CODE = codeOnly(ROUTES);

const externalTransferBlock = (): string => {
  const start = ROUTES_CODE.indexOf('scope: "transfer.external"');
  expect(start, "could not locate the external transfer route").toBeGreaterThan(-1);
  // The money movement is in transfers/externalCore.ts, which the route calls.
  const core = codeOnly(fs.readFileSync(path.join(SRC, "transfers", "externalCore.ts"), "utf8"));
  return ROUTES_CODE.slice(start, start + 12_000) + core;
};

const calls: { url: string; body: any }[] = [];

beforeEach(() => {
  calls.length = 0;
  vi.stubGlobal("fetch", async (input: any, init?: any) => {
    const url = String(typeof input === "string" ? input : input?.url ?? input);
    if (/authenticate|token/i.test(url)) {
      return new Response(JSON.stringify({ accessToken: "stub-token", expiresIn: 3600 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    let body: any;
    try {
      body = init?.body ? JSON.parse(String(init.body)) : undefined;
    } catch {
      body = String(init?.body ?? "");
    }
    calls.push({ url, body });
    return new Response(JSON.stringify({ status: "SUCCESS", responseCode: "00" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const dispatchCalls = () => calls.filter((c) => c.url.includes("wallet_other_banks"));

describe("the amount instructed to 9PSB is the principal", () => {
  it("puts exactly the amount it was given on the wire, with no fee added", async () => {
    const transfers = await import("../psb-transfers");
    await transfers.sendMoney({
      amount: 1_000,
      reference: "PP-XFER-1",
      narration: "PulsePay Transfer",
      destinationBankCode: "000014",
      destinationAccountNumber: "0123456789",
      destinationAccountName: "PULSEPAY/TEST BENEFICIARY",
      sourceAccountNumber: "1100000001",
    });

    expect(dispatchCalls()).toHaveLength(1);
    expect(dispatchCalls()[0]!.body?.order?.amount).toBe("1000");
    expect(dispatchCalls()[0]!.body?.order?.currency).toBe("NGN");
  });

  it("does not ask 9PSB to collect a fee on our behalf", async () => {
    const transfers = await import("../psb-transfers");
    await transfers.sendMoney({
      amount: 1_000,
      reference: "PP-XFER-2",
      narration: "PulsePay Transfer",
      destinationBankCode: "000014",
      destinationAccountNumber: "0123456789",
      destinationAccountName: "PULSEPAY/TEST BENEFICIARY",
      sourceAccountNumber: "1100000001",
    });

    const merchant = dispatchCalls()[0]!.body?.merchant;
    expect(merchant?.isFee, "9PSB was asked to charge a fee as well as PulsePay").toBe(false);
    expect(merchant?.merchantFeeAmount ?? "").toBe("");
  });
});

describe("the route hands the provider the principal, not the customer's debit", () => {
  it("dispatches `parsed` (the principal) and never `total`", () => {
    const block = externalTransferBlock();

    const dispatch = block.match(/transfers\.sendMoney\(\{([\s\S]{0,900}?)\}\)/);
    expect(dispatch, "could not find the transfers.sendMoney call").toBeTruthy();
    const args = dispatch![1]!;

    expect(args, "the amount sent to 9PSB must be the principal").toMatch(/amount:\s*parsed\b/);
    expect(args, "the customer's total debit was sent to the provider").not.toMatch(
      /amount:\s*total\b/,
    );
  });

  it("debits the wallet the total but records principal and fee separately", () => {
    const block = externalTransferBlock();

    expect(block).toMatch(/total\s*=\s*koboToNumber\(addKobo\(toKobo\(parsed\),\s*toKobo\(TRANSFER_FEE\)\)\)/);

    const insert = block.match(/insert\(bankTransfers\)\.values\(\{([\s\S]{0,900}?)\}\)/);
    expect(insert, "could not find the bank_transfers insert").toBeTruthy();
    expect(insert![1]!).toMatch(/amount:\s*parsed\.toFixed\(2\)/);
    expect(insert![1]!).toMatch(/fee:\s*TRANSFER_FEE\.toFixed\(2\)/);
  });
});

describe("revenue is the fee, not the customer's debit", () => {
  it("books the fee as platform revenue, with the provider cost and margin beside it", () => {
    const block = externalTransferBlock();
    const revenue = block.match(/insert\(platformRevenue\)\.values\(\{([\s\S]{0,700}?)\}\)/);
    expect(revenue, "a transfer must book its margin split").toBeTruthy();
    const fields = revenue![1]!;

    expect(fields).toMatch(/type:\s*"transfer_margin"/);
    expect(fields, "revenue must be the fee, not the debit").toMatch(
      /amount:\s*TRANSFER_FEE\.toFixed\(2\)/,
    );
    expect(fields).not.toMatch(/amount:\s*total/);
    expect(fields).not.toMatch(/amount:\s*parsed/);

    expect(fields).toMatch(/wholesaleCost:\s*feeResult\.wholesaleCost\.toFixed\(2\)/);
    expect(fields).toMatch(/netMargin:\s*feeResult\.netMargin\.toFixed\(2\)/);
  });

  it("computes net margin as fee minus provider cost, in exact kobo", () => {
    expect(codeOnly(PRICING)).toMatch(
      /netMargin:\s*koboToNumber\(subKobo\(toKobo\(fee\),\s*toKobo\(wholesaleCost\)\)\)/,
    );
  });

  it("keeps 9PSB's wholesale rate card out of the customer-facing fee", () => {
    expect(codeOnly(FEES)).toMatch(/export function psbDisbursementCost/);
    const block = externalTransferBlock();
    expect(block).not.toMatch(/psbDisbursementCost/);
  });
});

describe("the admin revenue view reports a coherent set of figures", () => {
  const analyticsBlock = (): string => {
    const start = ROUTES_CODE.indexOf('"/api/admin/revenue/analytics"');
    expect(start, "could not locate the revenue analytics route").toBeGreaterThan(-1);
    return ROUTES_CODE.slice(start, start + 4_000);
  };

  it("derives cost of revenue so gross − cost === profit", () => {
    const block = analyticsBlock();
    expect(block).toMatch(
      /totalProviderCost\s*=\s*koboToNumber\(subKobo\(toKobo\(totalRevenue\),\s*toKobo\(totalProfit\)\)\)/,
    );
    expect(block).toMatch(/providerSettlement\s*=\s*koboToNumber\(sumKobo\(/);
  });

  it("counts an internal transfer once, not on both sides", () => {
    expect(analyticsBlock()).toMatch(/transactions\.type\}\s*<>\s*'transfer_in'/);
  });
});

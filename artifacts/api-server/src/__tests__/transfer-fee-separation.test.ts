/**
 * PulsePay's fee is never sent to the provider, and never mistaken for revenue.
 *
 * ## The defect class this exists to prevent
 *
 * A customer sending ₦1,000 with a ₦15 PulsePay fee produces FIVE distinct figures, and
 * confusing any two of them is a money bug:
 *
 *   transfer principal   ₦1,000  — what the beneficiary must receive
 *   PulsePay fee         ₦15     — our charge, added on top
 *   customer debit       ₦1,015  — principal + fee, what leaves the wallet
 *   instructed to 9PSB   ₦1,000  — the PRINCIPAL, never the debit
 *   9PSB's cost to us    ₦10     — wholesale, deducted from our fee, not from the principal
 *
 * The two failure modes are opposite and both are severe:
 *
 *   • **Instructing the provider with the debit** (₦1,015) overpays the beneficiary by the
 *     fee on every single transfer, out of PulsePay's float. It is silent — the transfer
 *     succeeds, the customer is happy, and the loss only appears in reconciliation.
 *   • **Recording the debit as revenue** (₦1,015 instead of ₦15) overstates income by ~68x
 *     on this example. Revenue is what a business is valued and taxed on.
 *
 * Neither is hypothetical: `order.amount` is a string on the wire, and `total` and `parsed`
 * are both in scope at the call site, one identifier apart.
 *
 * ## Why this is partly a source-text test
 *
 * The dispatch assertions below are real: `fetch` is stubbed and the actual 9PSB payload is
 * inspected, the same technique as `external-transfer-beneficiary-name.test.ts`. But the
 * route itself cannot be invoked without a live wallet, a provisioned virtual account, a
 * KYC tier and a PIN, so the choice of WHICH variable is handed to the provider is pinned by
 * reading the source. That is the weaker form of proof, and it is used only where the
 * stronger one is unavailable — an integration test that needed a database would be skipped
 * in CI, and a skipped test protects nothing.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
// Set before importing psb-waas: it reads these at module load and `psbWaasEnabled` gates
// every request, so a later assignment leaves calls throwing "credentials not configured".
process.env.PSB_BASE_URL ??= "https://sandbox.example.invalid";
process.env.PSB_WAAS_USERNAME ??= "test-user";
process.env.PSB_WAAS_PASSWORD ??= "test-pass";
process.env.PSB_WAAS_CLIENT_ID ??= "test-client";
process.env.PSB_WAAS_CLIENT_SECRET ??= "test-secret";

const SRC = path.resolve(__dirname, "..");
const ROUTES = fs.readFileSync(path.join(SRC, "routes", "routes.ts"), "utf8");
const PRICING = fs.readFileSync(path.join(SRC, "pricing.ts"), "utf8");
const FEES = fs.readFileSync(path.join(SRC, "fees.ts"), "utf8");

/** Comments describe the rule; only code can break it. */
const codeOnly = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");

const ROUTES_CODE = codeOnly(ROUTES);

/**
 * The external-transfer route body, isolated.
 *
 * Scoped so an assertion about "the amount handed to the provider" cannot be satisfied — or
 * broken — by an unrelated `sendMoney` elsewhere in a 25,000-line file.
 */
const externalTransferBlock = (): string => {
  const start = ROUTES_CODE.indexOf('scope: "transfer.external"');
  expect(start, "could not locate the external transfer route").toBeGreaterThan(-1);
  // Through the dispatch and its result handling; generous enough to include the whole flow.
  return ROUTES_CODE.slice(start, start + 12_000);
};

// ── The wire payload, exercised for real with `fetch` stubbed ─────────────────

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
      amount: 1_000, // the principal a customer asked to send
      reference: "PP-XFER-1",
      narration: "PulsePay Transfer",
      destinationBankCode: "000014",
      destinationAccountNumber: "0123456789",
      destinationAccountName: "PULSEPAY/TEST BENEFICIARY",
      sourceAccountNumber: "1100000001",
      idempotencyKey: "PP-XFER-1",
    });

    expect(dispatchCalls()).toHaveLength(1);
    /*
     * `order.amount` is where 9PSB read the figure to pay. Asserting the exact string, in that
     * exact location, is the point: a fee added anywhere between the route and the wire shows up
     * here as "1015" and nowhere else, because the transfer still succeeds.
     */
    expect(dispatchCalls()[0]!.body?.order?.amount).toBe("1000");
    expect(dispatchCalls()[0]!.body?.order?.currency).toBe("NGN");
  });

  it("does not ask 9PSB to collect a fee on our behalf", async () => {
    /*
     * 9PSB's `merchant` block can instruct them to take a fee into a nominated account. PulsePay
     * collects its fee itself, in-wallet, before dispatch. If both were ever active the customer
     * would pay the fee twice — once in the debit and once out of the transfer — so "we do not use
     * this mechanism" is a property worth pinning rather than a coincidence of the current config.
     */
    const transfers = await import("../psb-transfers");
    await transfers.sendMoney({
      amount: 1_000,
      reference: "PP-XFER-2",
      narration: "PulsePay Transfer",
      destinationBankCode: "000014",
      destinationAccountNumber: "0123456789",
      destinationAccountName: "PULSEPAY/TEST BENEFICIARY",
      sourceAccountNumber: "1100000001",
      idempotencyKey: "PP-XFER-2",
    });

    const merchant = dispatchCalls()[0]!.body?.merchant;
    expect(merchant?.isFee, "9PSB was asked to charge a fee as well as PulsePay").toBe(false);
    expect(merchant?.merchantFeeAmount ?? "").toBe("");
  });
});

describe("the route hands the provider the principal, not the customer's debit", () => {
  it("dispatches `parsed` (the principal) and never `total`", () => {
    const block = externalTransferBlock();

    // The dispatch call, and the amount argument it carries.
    const dispatch = block.match(/transfers\.sendMoney\(\{([\s\S]{0,900}?)\}\)/);
    expect(dispatch, "could not find the transfers.sendMoney call").toBeTruthy();
    const args = dispatch![1]!;

    expect(args, "the amount sent to 9PSB must be the principal").toMatch(/amount:\s*parsed\b/);
    /*
     * The specific catastrophe: `total` is principal + fee and is in scope right here. Sending it
     * overpays every beneficiary by the fee, out of PulsePay's own float, with no failure to
     * notice — so this asserts the wrong variable is absent, not merely that the right one is
     * present.
     */
    expect(args, "the customer's total debit was sent to the provider").not.toMatch(
      /amount:\s*total\b/,
    );
  });

  it("debits the wallet the total but records principal and fee separately", () => {
    const block = externalTransferBlock();

    // The wallet debit is the total — the customer really does lose principal + fee.
    expect(block).toMatch(/total\s*=\s*koboToNumber\(addKobo\(toKobo\(parsed\),\s*toKobo\(TRANSFER_FEE\)\)\)/);

    /*
     * `bank_transfers` is the authoritative decomposition: `amount` is the principal the
     * beneficiary receives and `fee` is ours. Collapsing them into one column is what makes a
     * fee irrecoverable from the record afterwards.
     */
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
    /*
     * The revenue amount is the FEE. Booking `total` here would report a ₦1,000 transfer as
     * ₦1,015 of income — the customer's own principal counted as PulsePay's earnings.
     */
    expect(fields, "revenue must be the fee, not the debit").toMatch(
      /amount:\s*TRANSFER_FEE\.toFixed\(2\)/,
    );
    expect(fields).not.toMatch(/amount:\s*total/);
    expect(fields).not.toMatch(/amount:\s*parsed/);

    // Provider cost and net margin are stored, not derived later from a fee alone.
    expect(fields).toMatch(/wholesaleCost:\s*feeResult\.wholesaleCost\.toFixed\(2\)/);
    expect(fields).toMatch(/netMargin:\s*feeResult\.netMargin\.toFixed\(2\)/);
  });

  it("computes net margin as fee minus provider cost, in exact kobo", () => {
    // The margin identity lives in pricing.ts and must not drift to float arithmetic.
    expect(codeOnly(PRICING)).toMatch(
      /netMargin:\s*koboToNumber\(subKobo\(toKobo\(fee\),\s*toKobo\(wholesaleCost\)\)\)/,
    );
  });

  it("keeps 9PSB's wholesale rate card out of the customer-facing fee", () => {
    /*
     * `psbDisbursementCost` is what 9PSB charges US. It belongs in `wholesaleCost` so margin can
     * be computed, and it must never be added to the customer's debit or to the principal — the
     * customer pays the admin-configured fee, whatever our cost happens to be.
     */
    expect(codeOnly(FEES)).toMatch(/export function psbDisbursementCost/);
    const block = externalTransferBlock();
    expect(block).not.toMatch(/psbDisbursementCost/);
  });
});

describe("the admin revenue view reports a coherent set of figures", () => {
  /** The `/api/admin/revenue/analytics` handler body. */
  const analyticsBlock = (): string => {
    const start = ROUTES_CODE.indexOf('"/api/admin/revenue/analytics"');
    expect(start, "could not locate the revenue analytics route").toBeGreaterThan(-1);
    return ROUTES_CODE.slice(start, start + 4_000);
  };

  it("derives cost of revenue so gross − cost === profit", () => {
    /*
     * `wholesale_cost` does not mean the same thing on every row: for a transfer it is a provider
     * FEE, but for airtime/data/bills it is the FACE VALUE the provider charged (a pass-through the
     * customer's own payment covers). Summing the column mixed the two and produced a provider cost
     * LARGER than gross fees — the shape that reads as a catastrophic loss on a platform that never
     * lost money, and which made the reported triple fail its own arithmetic.
     *
     * `financial-position` already reasoned this out; this endpoint kept the summed column, so two
     * admin screens disagreed about the same ledger.
     */
    const block = analyticsBlock();
    expect(block).toMatch(
      /totalProviderCost\s*=\s*koboToNumber\(subKobo\(toKobo\(totalRevenue\),\s*toKobo\(totalProfit\)\)\)/,
    );
    // The raw sum is still reported, under the name financial-position uses for it.
    expect(block).toMatch(/providerSettlement\s*=\s*koboToNumber\(sumKobo\(/);
  });

  it("counts an internal transfer once, not on both sides", () => {
    /*
     * A PulsePay→PulsePay transfer writes `transfer_out` AND `transfer_in` for one movement of
     * money. Summing both doubled volume and count, and `avgTransaction` was computed from a
     * doubled numerator over a doubled denominator, so it looked plausible while being derived
     * from figures that were not.
     */
    expect(analyticsBlock()).toMatch(/transactions\.type\}\s*<>\s*'transfer_in'/);
  });
});

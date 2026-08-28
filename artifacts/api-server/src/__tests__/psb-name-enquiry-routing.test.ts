/**
 * A 9PSB account number is looked up at 9PSB, not sent out over NIBSS.
 *
 * ## Why this matters beyond tidiness
 *
 * 9PSB have confirmed twice (2026-08-04, again 2026-08-29) that their sandbox only
 * simulates 9PSB-to-9PSB using bank code 120001, and that other Nigerian banks work
 * only in production. Separately, they have still not told us where the account name
 * appears in a successful `other_banks_enquiry` response — the only 200 example in the
 * collection they supplied is `{}`.
 *
 * Put those together and `other_banks_enquiry` is currently untestable: the one bank we
 * can reach in sandbox is 9PSB, and 9PSB's own accounts had no business going through
 * an inter-bank enquiry in the first place. `wallet_enquiry` is the direct endpoint for
 * their NUBANs, it takes no bank code at all, and its response IS documented — the name
 * is at `data.name`.
 *
 * So routing 120001 to `wallet_enquiry` is what turns "blocked until 9PSB replies" into
 * "we can confirm beneficiary names today". These tests pin that routing, and pin the
 * two things that must not regress with it: an empty name is never a confirmed account,
 * and a third party's balances never leave this module.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
/*
 * Set before importing psb-waas: it reads these at module load and `psbWaasEnabled`
 * gates every request, so assigning them later would leave every call throwing
 * "credentials not configured" instead of exercising the routing.
 */
process.env.PSB_BASE_URL ??= "https://sandbox.example.invalid";
process.env.PSB_WAAS_USERNAME ??= "test-user";
process.env.PSB_WAAS_PASSWORD ??= "test-pass";
process.env.PSB_WAAS_CLIENT_ID ??= "test-client";
process.env.PSB_WAAS_CLIENT_SECRET ??= "test-secret";

/**
 * Every WAAS call funnels through one authenticated request helper, so intercepting
 * `fetch` captures the endpoint AND the body — which is the thing under test. Stubbing
 * the higher-level functions instead would assert only that the test's own stub was
 * called.
 */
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
    // The token call is bookkeeping, not part of what is being asserted.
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

/** The endpoint the last name enquiry actually hit. */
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
    /*
     * `wallet_enquiry` takes a bare `accountNo`. Sending it a `customer.account.bank`
     * wrapper would be the other endpoint's contract and would fail — so the body shape
     * is part of the routing decision, not incidental.
     */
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
    /*
     * The bank code arrives from a client-side picker and is echoed back as a string.
     * A stray space must not silently demote a 9PSB lookup to an inter-bank one — in
     * sandbox that is the difference between a working enquiry and an untestable one.
     */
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
    /*
     * The expected answer to a mistyped account number. `walletEnquiry` coalesces a
     * missing name to "" rather than throwing, so without this guard the caller would
     * receive a confirmed-looking account with an empty name — the exact "green tick,
     * no name, Continue enabled" bug that started this whole thread, reintroduced on a
     * new endpoint.
     */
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
    // 9PSB echo the number back next to the name in several payload variants.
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
    /*
     * `wallet_enquiry` answers with materially more than a name: the account holder's
     * BVN, email, phone, tier, and their ledger and available balances. This is somebody
     * who is not our customer, and the enquiry exists so OUR customer can confirm who
     * they are paying — nothing more.
     *
     * Asserted as an exact key set rather than a few `not.toHaveProperty` checks,
     * because the risk is a future widening of the return type quietly carrying a
     * balance out to a route that spreads it into a response.
     */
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
    /*
     * There are two independent seams onto this provider — `psb-transfers` (used by the
     * transfer routes) and `PsbAdapter` (used by PaymentService). If only one of them
     * routed 120001 correctly, whether a customer could confirm a 9PSB beneficiary
     * would depend on which code path their screen happened to use. Source-level because
     * the point is that neither seam re-implements the choice.
     */
    const fs = await import("fs");
    const path = await import("path");
    const src = (rel: string) =>
      fs.readFileSync(path.resolve(__dirname, "..", rel), "utf8");

    expect(src("psb-transfers.ts")).toContain("waas.resolveBankAccountName(accountNumber, bankCode)");
    expect(src("payment/adapters/PsbAdapter.ts")).toContain(
      "psb.resolveBankAccountName(accountNumber, bankCode)",
    );

    // And neither calls the inter-bank endpoint directly any more.
    for (const f of ["psb-transfers.ts", "payment/adapters/PsbAdapter.ts"]) {
      const live = src(f).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
      expect(live).not.toContain("verifyOtherBankAccount(");
    }
  });
});

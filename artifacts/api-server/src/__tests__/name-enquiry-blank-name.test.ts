/**
 * A name enquiry that returns no name is a FAILED enquiry, not a confirmed account.
 *
 * ## What was wrong
 *
 * Reported as "when I put account number it doesn't automatically appear". The
 * lookup was in fact firing, and 9PSB was answering HTTP 200 — the name was being
 * discarded on the way back.
 *
 * `verifyOtherBankAccount` guessed three paths for the name (`accountName`,
 * `name`, `account.name`) and coalesced everything else to `""`. The response
 * shape that mirrors the request body we send — `customer.account.name` — was not
 * among them. The endpoint's only 200 example in `docs/9psb-waas.postman.json` is
 * `{}`, so the real field name cannot be read off the contract.
 *
 * That empty string was then reported as success: `/resolve-account` answered
 * `{ resolved: true, accountName: "" }`, and both clients read `resolved` as the
 * signal to render their confirmed-account state. The customer saw a green tick
 * beside an empty name with Continue enabled, and `POST /api/transfers/external`
 * would have been handed `""` as the beneficiary name.
 *
 * ## Why this file exists
 *
 * The bug survived because nothing asserted the invariant and nothing was logged —
 * an unrecognised payload became a confident empty answer in silence. These are
 * the assertions that make that impossible to reintroduce:
 *
 *   - the shapes a name may arrive in all resolve, including `customer.account.name`
 *   - the bank's own name is never passed off as the account holder's
 *   - the account number is never passed off as a name
 *   - no name THROWS rather than returning a blank
 */
import { describe, it, expect, vi, beforeAll, afterEach } from "vitest";

// Set before importing psb-waas: the module reads these into consts at load time,
// and `psbWaasEnabled` (which gates getToken) is computed from them.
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
    /*
     * The shape that mirrors the request body we send
     * (`{ customer: { account: { bank, number } } }`). This is the one the old
     * three-path guess missed, and the most likely cause of the live report.
     */
    [
      "customer.account.name — mirrors the request body",
      { customer: { account: { name: "ADEBAYO O TUNDE", number: "9041572827", bank: "100004" } } },
      "ADEBAYO O TUNDE",
    ],
    // The three the previous implementation already handled. Must not regress.
    ["accountName at the top level", { accountName: "NGOZI EZE" }, "NGOZI EZE"],
    ["a bare name", { name: "MUSA BELLO" }, "MUSA BELLO"],
    ["account.name", { account: { name: "CHIOMA N" } }, "CHIOMA N"],
    // Spellings a Nigerian provider plausibly uses.
    ["snake_case account_name", { account_name: "IBRAHIM SANI" }, "IBRAHIM SANI"],
    ["beneficiaryName", { beneficiaryName: "FUNKE A" }, "FUNKE A"],
    // Anything not predicted, found by the bounded sweep.
    [
      "an unpredicted nesting",
      { result: { beneficiary: { accountName: "TOLU ADE" } } },
      "TOLU ADE",
    ],
  ])("resolves %s", (_label, payload, expected) => {
    expect(extractAccountName(payload)).toBe(expected);
  });

  it("never passes the bank's own name off as the account holder's", () => {
    /*
     * "Paycom(opay)" as the recipient name would be worse than no name: it looks
     * like a successful enquiry, so nobody would question it, and the customer
     * would authorise a transfer to an account they had not actually identified.
     */
    expect(extractAccountName({ bank: { name: "Paycom(opay)", code: "100004" } })).toBe("");
    expect(extractAccountName({ bankName: "Paycom(opay)" })).toBe("");
  });

  it("never passes the account number off as a name", () => {
    // 9PSB echoes the number back, sometimes keyed next to the name.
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

/** Stub 9PSB end to end: authenticate, then answer the enquiry with `enquiryData`. */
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
    /*
     * The heart of the bug. Returning `{ accountName: "" }` here is what let the
     * route answer `resolved: true` for an account nobody had identified.
     */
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
    /*
     * The diagnostic that makes the next unknown shape a one-line fix instead of
     * another silent failure. Keys only: a name enquiry response holds a real
     * person's name and account number, and neither belongs in a log.
     */
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    stubProvider({ customer: { account: { holder: "CONFIDENTIAL NAME", number: "9041572827" } } });

    await expect(verifyOtherBankAccount("9041572827", "100004")).rejects.toThrow();

    const logged = spy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logged).toContain("payload shape:");
    expect(logged).toContain("customer");
    expect(logged).toContain("holder");
    // The values themselves must not be there.
    expect(logged).not.toContain("CONFIDENTIAL NAME");
    expect(logged).not.toContain("9041572827");
    spy.mockRestore();
  });
});

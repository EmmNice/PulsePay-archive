/**
 * The account name we store is the one 9PSB actually hold.
 *
 * ## How this was found
 *
 * A sandbox `open_wallet` probe on 2026-08-29 sent `lastName: "Linus"`,
 * `otherNames: "Michael"` and 9PSB answered:
 *
 *     { "status": "SUCCESS", "message": "Account Opening successful",
 *       "data": { "accountNumber": "1100092170", "customerID": "009217",
 *                 "fullName": "PULSEPAY/MICHAEL LINUS" } }
 *
 * Note what that reveals: `open_wallet` has **no account-name parameter**. It takes
 * `lastName` and `otherNames`, and 9PSB compose the account name themselves —
 * `PULSEPAY/<otherNames> <lastName>`.
 *
 * ## The bug
 *
 * Provisioning built its own string, `PP / <surname> <first> <middle>`, and stored THAT as
 * `virtual_accounts.account_name`. The provider never received it and does not use it. So
 * the name in our app and the name at the bank differed — in wording *and* in word order:
 *
 *     ours:  "PP / LINUS MICHAEL"
 *     9PSB:  "PULSEPAY/MICHAEL LINUS"
 *
 * The consequence is not cosmetic. Every Nigerian bank transfer shows the beneficiary name
 * from a name enquiry against the destination account, and that enquiry returns 9PSB's
 * version. A sender would read a name that did not match what the customer had told them,
 * which is precisely the moment a careful person abandons a transfer — or worse, decides
 * the account is not really theirs.
 *
 * The giveaway that it was an oversight rather than a decision: the `allAccounts` JSON blob
 * written on the same call already recorded the provider's value. The right answer was
 * being stored in a string nothing reads, while the column every screen reads got the
 * wrong one.
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const SRC = path.resolve(__dirname, "..");
const ROUTES = fs.readFileSync(path.join(SRC, "routes", "routes.ts"), "utf8");
const PSB_WAAS = fs.readFileSync(path.join(SRC, "psb-waas.ts"), "utf8");

describe("open_wallet does not accept an account name", () => {
  it("OpenWalletParams has no accountName field — 9PSB derive it", () => {
    /*
     * The fact the whole fix rests on. If a future version of their API DID accept an
     * account name, this test failing is the signal to revisit which side owns the value.
     */
    const at = PSB_WAAS.indexOf("export interface OpenWalletParams {");
    expect(at).toBeGreaterThan(-1);
    const decl = PSB_WAAS.slice(at, PSB_WAAS.indexOf("\n}", at));
    expect(decl).not.toMatch(/\baccountName\b/);
    // It takes the name PARTS instead, which is what they compose from.
    expect(decl).toContain("lastName");
    expect(decl).toContain("otherNames");
  });
});

describe("provisioning stores the provider's name", () => {
  /** The `storage.createVirtualAccount({ … })` call inside `provisionPsbWallet`. */
  const persistCall = (() => {
    const at = ROUTES.indexOf("createdAccount = await storage.createVirtualAccount({");
    expect(at, "the provisioning persist call was not found").toBeGreaterThan(-1);
    return ROUTES.slice(at, at + 3000);
  })();

  it("prefers the provider's returned name over our constructed one", () => {
    expect(persistCall).toContain("accountName: created.accountName ?? acctName");
  });

  it("does not store our own constructed string unconditionally", () => {
    /*
     * The regression this guards. `accountName: acctName` looks entirely reasonable in
     * isolation — it is the name we asked for — which is why it survived review.
     */
    const live = persistCall
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/(^|[^:])\/\/.*$/gm, "$1");
    expect(live).not.toMatch(/accountName:\s*acctName\s*,/);
  });

  it("still falls back to our own name when the provider returns none", () => {
    /*
     * `account_name` is NOT NULL and is rendered on the customer's funding screen, so
     * there must always be a value. A provider response missing `fullName` must degrade to
     * something readable rather than to an empty column.
     */
    expect(persistCall).toContain("?? acctName");
  });

  it("reads the provider's name from both the open and the adopt paths", () => {
    /*
     * Two ways a wallet arrives: `open_wallet` succeeds, or 9PSB report an existing wallet
     * for the BVN and we adopt it via `get_wallet`. Both populate `created.accountName`,
     * and the adopt path is the one more likely to disagree with our constructed string —
     * it is somebody else's earlier record of the same person.
     */
    expect(ROUTES).toContain("accountName: (opened as any).accountName ?? acctName");
    expect(ROUTES).toContain("accountName: w.fullName ?? w.accountName ?? acctName");
  });
});

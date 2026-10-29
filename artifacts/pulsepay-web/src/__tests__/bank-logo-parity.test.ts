import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { bankShortLabel, bankTile } from "@workspace/nigeria";

const WEB = join(__dirname, "..");
const MOBILE = join(__dirname, "..", "..", "..", "pulsepay-mobile");

const read = (abs: string) => readFileSync(abs, "utf8");
const TRANSFER = read(join(WEB, "pages", "Transfer.tsx"));
const ADD_FUNDS = read(join(WEB, "pages", "AddFunds.tsx"));
const BANK_LOGO = read(join(WEB, "components", "brand", "BankLogo.tsx"));
const MOBILE_TRANSFER_LOGIC = read(join(MOBILE, "lib", "transferLogic.ts"));
const MOBILE_SEND_EXTERNAL = read(join(MOBILE, "app", "send-external.tsx"));

describe("web no longer derives its own bank label", () => {
  it("the inline replace chain is gone", () => {
    expect(TRANSFER).not.toMatch(/\.replace\(\s*["']\s+Bank["']/);
    expect(TRANSFER).not.toMatch(/\.replace\(\s*["']\s+MFB["']/);
    expect(TRANSFER).not.toMatch(/\.replace\(\s*["']\s+Limited["']/);
  });

  it("no local bank-label helper has been reintroduced anywhere in web", () => {
    for (const [name, source] of [
      ["Transfer.tsx", TRANSFER],
      ["AddFunds.tsx", ADD_FUNDS],
      ["BankLogo.tsx", BANK_LOGO],
    ] as const) {
      expect(source, `${name} must not declare its own bank short-code table`).not.toMatch(
        /BANK_SHORT_CODES|BANK_NOISE/,
      );
    }
  });
});

describe("both platforms resolve a bank through the shared table", () => {
  it("web's BankLogo calls bankTile from @workspace/nigeria", () => {
    expect(BANK_LOGO).toMatch(/from ["']@workspace\/nigeria["']/);
    expect(BANK_LOGO).toMatch(/bankTile\(/);
  });

  it("mobile's bankShortCode delegates to the shared bankShortLabel", () => {
    expect(MOBILE_TRANSFER_LOGIC).toMatch(/from ["']@workspace\/nigeria["']/);
    expect(MOBILE_TRANSFER_LOGIC).toMatch(
      /export function bankShortCode[\s\S]{0,200}?return bankShortLabel\(bankName, maxLength\)/,
    );
  });

  it("mobile no longer holds its own copy of the table", () => {
    expect(MOBILE_TRANSFER_LOGIC).not.toMatch(/const BANK_SHORT_CODES/);
    expect(MOBILE_TRANSFER_LOGIC).not.toMatch(/const BANK_NOISE/);
  });
});

describe("the tile appears where a customer picks or confirms a bank", () => {
  it("is imported by the transfer page", () => {
    expect(TRANSFER).toMatch(/import \{ BankLogo \} from ["']@\/components\/brand\/BankLogo["']/);
  });

  it("appears in the bank picker dropdown", () => {
    expect(TRANSFER).toMatch(/<BankLogo code=\{b\.code\} name=\{b\.name\}/);
  });

  it("appears on the beneficiary rows, keyed on the stored bank code", () => {
    const uses = MOBILE_SEND_EXTERNAL.match(/recipientBankCode/g) ?? [];
    expect(uses.length).toBeGreaterThan(0);
    expect(TRANSFER).toMatch(/<BankLogo\s+code=\{b\.recipientBankCode\}/);
  });

  it("appears on the confirmation step, which is the last chance to spot a wrong bank", () => {
    expect(TRANSFER).toMatch(/<BankLogo code=\{selectedBank\} name=\{selectedBankName\}/);
  });

  it("appears on the funding-account cards, which were all one generic icon", () => {
    expect(ADD_FUNDS).toMatch(/<BankLogo code=\{acct\.bankCode\} name=\{acct\.bankName\}/);
    expect(ADD_FUNDS).not.toMatch(/Building2/);
  });

  it("mobile's bank picker draws the bank's logo over the shared tile", () => {
    expect(MOBILE_SEND_EXTERNAL).toMatch(/<BankLogo name=\{b\.name\} code=\{b\.code\} logoUrl=\{b\.logoUrl\}/);
    expect(MOBILE_SEND_EXTERNAL).toContain("<BankLogo name={bankName} code={bankCode}");
    expect(MOBILE_SEND_EXTERNAL).not.toMatch(/styles\.bankMark, \{ backgroundColor: `\$\{colors\.primary\}14` \}/);
  });
});

describe("the component fails safe", () => {
  it("renders nothing when it has neither a code nor a name", () => {
    expect(BANK_LOGO).toMatch(/if \(!code && !name\) return null/);
  });

  it("shows the bank's own logo, and a bank building in the theme colour when there is none", () => {
    expect(BANK_LOGO).toMatch(/<img src=\{url!\}/);
    expect(BANK_LOGO).toMatch(/onError=\{\(\) => setFailed\(true\)\}/);
    expect(BANK_LOGO).toMatch(/bg-primary text-primary-foreground/);
    expect(BANK_LOGO).toMatch(/<Landmark /);
    expect(BANK_LOGO).not.toMatch(/\{tile\.short\}/);
  });

  it("uses radius and type tokens, which design-lint holds at a zero baseline", () => {
    expect(BANK_LOGO).toMatch(/rounded-full/);
    expect(BANK_LOGO).not.toMatch(/rounded-\[/);
    expect(BANK_LOGO).not.toMatch(/text-\[/);
  });

  it("can be marked decorative so a screen reader does not read every row twice", () => {
    expect(BANK_LOGO).toMatch(/decorative/);
    expect(BANK_LOGO).toMatch(/"aria-hidden": true/);
  });
});

describe("the shared label is the one both platforms would have produced", () => {
  it("gives the initialisms the old web chain got wrong", () => {
    expect(bankShortLabel("Guaranty Trust Bank")).toBe("GTB");
    expect(bankShortLabel("United Bank for Africa")).toBe("UBA");
    expect(bankShortLabel("First City Monument Bank")).toBe("FCMB");
  });

  it("still resolves a bank the table has never seen", () => {
    const tile = bankTile({ name: "Some New Microfinance Bank" });
    expect(tile.known).toBe(false);
    expect(tile.short).toBe("SOME");
  });
});

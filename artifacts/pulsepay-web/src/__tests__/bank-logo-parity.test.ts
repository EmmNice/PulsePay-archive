/**
 * One bank, one label, on both platforms.
 *
 * ## The drift this closes
 *
 * The short label under a bank was derived twice, in two places, differently:
 *
 *   mobile  `lib/transferLogic.ts`  → a tested regex table   → "Guaranty Trust Bank" = "GTB"
 *   web     `pages/Transfer.tsx`    → an inline replace chain → "Guaranty Trust Bank" = "Guaranty Trust"
 *
 * `.replace(" Bank", "").replace(" MFB", "").replace(" Limited", "")` gets the common cases
 * roughly right and is wrong for exactly the banks everybody knows by an initialism — GTB, UBA,
 * FCMB — none of which fall out of removing a suffix. So the same beneficiary, in the same
 * transfer flow, was labelled one way on the phone and another in the browser.
 *
 * The derivation now lives once in `@workspace/nigeria`. These tests are what stop a third
 * implementation appearing the next time somebody needs a short bank name in a hurry.
 *
 * ## Why source assertions here
 *
 * This app has no `@testing-library/react` — its suite is logic plus source assertions, the same
 * shape as `cardWebMobileParity.test.ts`. So the behaviour of the shared table is tested where it
 * lives (`lib/nigeria/src/__tests__/banks.test.ts`, 27 cases including a WCAG contrast check on
 * every tile), and what is checked here is the wiring: that web calls the shared table, that it
 * has stopped deriving its own, and that mobile is pointed at the same one.
 */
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
    /*
     * The specific expression, pinned. A regex for `.replace(" Bank"` rather than the whole chain,
     * because any one of those links reappearing is the same bug starting again.
     */
    expect(TRANSFER).not.toMatch(/\.replace\(\s*["']\s+Bank["']/);
    expect(TRANSFER).not.toMatch(/\.replace\(\s*["']\s+MFB["']/);
    expect(TRANSFER).not.toMatch(/\.replace\(\s*["']\s+Limited["']/);
  });

  it("no local bank-label helper has been reintroduced anywhere in web", () => {
    // A second implementation is the failure mode, and it would not necessarily be in Transfer.tsx.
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
    /*
     * Delegation rather than duplication. `bankShortCode` is kept as a name because six mobile
     * call sites and 31 existing tests use it — re-pointing the implementation is a change those
     * tests can verify, whereas renaming it everywhere is a change they cannot.
     */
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
  /*
   * The sites are named individually rather than counted. A count passes when a tile is added in
   * one place and removed from another, which is precisely the "logo shipped, still missing where
   * I look" outcome the owner has reported three times.
   */
  it("is imported by the transfer page", () => {
    expect(TRANSFER).toMatch(/import \{ BankLogo \} from ["']@\/components\/brand\/BankLogo["']/);
  });

  it("appears in the bank picker dropdown", () => {
    expect(TRANSFER).toMatch(/<BankLogo code=\{b\.code\} name=\{b\.name\}/);
  });

  it("appears on the beneficiary rows, keyed on the stored bank code", () => {
    /*
     * `recipientBankCode` is on `saved_beneficiaries` and was already being read for a React key,
     * so the identifier was in hand at this call site all along.
     */
    const uses = MOBILE_SEND_EXTERNAL.match(/recipientBankCode/g) ?? [];
    expect(uses.length).toBeGreaterThan(0);
    expect(TRANSFER).toMatch(/<BankLogo\s+code=\{b\.recipientBankCode\}/);
  });

  it("appears on the confirmation step, which is the last chance to spot a wrong bank", () => {
    expect(TRANSFER).toMatch(/<BankLogo code=\{selectedBank\} name=\{selectedBankName\}/);
  });

  it("appears on the funding-account cards, which were all one generic icon", () => {
    expect(ADD_FUNDS).toMatch(/<BankLogo code=\{acct\.bankCode\} name=\{acct\.bankName\}/);
    // The building icon it replaced is gone, not merely hidden behind it.
    expect(ADD_FUNDS).not.toMatch(/Building2/);
  });

  it("mobile's two existing tile slots use the shared colours", () => {
    // Both already had a correctly sized square; both were painted the same PulsePay coral for
    // every bank, which made them decoration rather than information.
    expect(MOBILE_SEND_EXTERNAL).toMatch(/bankBadge\(\{ code: b\.code, name: b\.name \}/);
    expect(MOBILE_SEND_EXTERNAL).toMatch(/backgroundColor: tile\.bg/);
    expect(MOBILE_SEND_EXTERNAL).not.toMatch(/styles\.bankMark, \{ backgroundColor: `\$\{colors\.primary\}14` \}/);
  });
});

describe("the component fails safe", () => {
  it("renders nothing rather than an empty coloured square", () => {
    /*
     * A blank tile reads as a broken image and invites somebody to wonder what failed to load.
     * `bankTile` returns an empty `short` only when there was neither a name nor a known code.
     */
    expect(bankTile({}).short).toBe("");
    expect(BANK_LOGO).toMatch(/if \(!tile\.short\) return null/);
  });

  it("takes the brand colour from data, since a bank's colour cannot be a theme token", () => {
    expect(BANK_LOGO).toMatch(/style=\{\{ backgroundColor: tile\.bg, color: tile\.fg \}\}/);
  });

  it("uses radius and type tokens, which design-lint holds at a zero baseline", () => {
    // `rounded-lg` and `text-micro`, never a bracketed arbitrary value. The lint is a text scan
    // over the whole file, so even a comment quoting the bracketed form counts as a violation.
    expect(BANK_LOGO).toMatch(/rounded-lg/);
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
    /*
     * What the inline chain returned, for contrast: "Guaranty Trust" (it only stripped " Bank"),
     * "United Bank for Africa" (no " Bank" suffix to strip), "First City Monument".
     */
    expect(bankShortLabel("Guaranty Trust Bank")).toBe("GTB");
    expect(bankShortLabel("United Bank for Africa")).toBe("UBA");
    expect(bankShortLabel("First City Monument Bank")).toBe("FCMB");
  });

  it("still resolves a bank the table has never seen", () => {
    // The bank list is 9PSB's and gains entries without us. An unknown bank is normal.
    const tile = bankTile({ name: "Some New Microfinance Bank" });
    expect(tile.known).toBe(false);
    expect(tile.short).toBe("SOME");
  });
});

/**
 * A receipt must never present an account number as a bank.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## The reported defect
 *
 * A customer forwarded their emailed transfer receipt. It read:
 *
 *     Recipient          FATAI GANIU
 *     Recipient bank     1100011303
 *     Account number     ••••••1303
 *
 * The "bank" is the recipient's account number, printed in full, one row above the same number
 * masked to its last four digits — so the masking these templates added to avoid a permanent
 * disclosure in a mailbox was undone by the field immediately above it.
 *
 * ## Cause
 *
 * `routes.ts` resolved the recipient bank as `req.body.bankName || accountNumber`, under a comment
 * reading "Get bank name from bank code" — which is not what it did. The mobile app's transfer
 * payload does not include `bankName`, so every transfer from the phone fell to the account-number
 * branch. The web app does send it, which is why this survived: invisible on the client most likely
 * to be exercised in a test, universal on the one customers use.
 *
 * The same expression appeared THREE more times, feeding the emailed receipt, the in-app success
 * receipt's `destination`, and `saved_beneficiaries.bank_name` — the last of which made the bad
 * label self-perpetuating, because the transfer screen reads the bank name back off a saved
 * beneficiary when one is tapped.
 *
 * ## What is asserted here
 *
 * Behaviour first: the resolver is pure and takes no account number at all, so the tests below
 * describe what it CAN return rather than trusting a guard. Then the route's three former
 * fallbacks, from source, because those are wiring rather than logic. Then the render-time guard
 * that stops receipts for rows written before the fix from printing the old value.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

import {
  MAX_BANK_NAME_CHARS,
  bankCodePlaceholder,
  isNotABankName,
  pickBankName,
  resolveRecipientBankName,
} from "../bankName.js";

/** The list shape `transfers.getBanks()` returns. */
const BANKS = [
  { code: "000013", name: "Guaranty Trust Bank" },
  { code: "000014", name: "Access Bank" },
  { code: "120001", name: "9 Payment Service Bank" },
];

/** The account number from the reported receipt. */
const ACCOUNT_NUMBER = "1100011303";

// ════════════════════════════════════════════════════════════════════════════
// 1. THE BANK CODE IS AUTHORITATIVE
// ════════════════════════════════════════════════════════════════════════════

describe("the name comes from the bank code", () => {
  it("resolves from the provider's list", () => {
    expect(pickBankName("000013", BANKS)).toBe("Guaranty Trust Bank");
    expect(pickBankName("120001", BANKS)).toBe("9 Payment Service Bank");
  });

  it("prefers the provider's list over whatever the client claimed", () => {
    /*
     * The client's string is a hint, not the answer. A client that sends a name disagreeing with
     * the bank code is describing a different institution from the one the money is routed to, and
     * the receipt must describe where the money actually went.
     */
    expect(pickBankName("000013", BANKS, "Some Other Bank")).toBe("Guaranty Trust Bank");
  });

  it("matches the code regardless of casing or surrounding space", () => {
    // The transfer screens send placeholder codes like `pulsepay`, with the client's own casing.
    expect(pickBankName("  000013  ", BANKS)).toBe("Guaranty Trust Bank");
    expect(pickBankName("PulsePay", [{ code: "pulsepay", name: "PulsePay" }])).toBe("PulsePay");
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 2. THE REPORTED BUG — THE ACCOUNT NUMBER CANNOT COME BACK
// ════════════════════════════════════════════════════════════════════════════

describe("an account number is never the answer", () => {
  it("does not return it for the mobile app's payload, whatever the bank list says", async () => {
    /*
     * THE REGRESSION TEST. The mobile payload has no `bankName`, which is the exact input that
     * produced the reported receipt. Every combination of list availability is checked, because the
     * old code did not consult the list at all and would have failed all three.
     */
    const cases: Array<readonly { code: string; name: string }[]> = [BANKS, []];
    for (const banks of cases) {
      const out = pickBankName("000013", banks, undefined);
      expect(out).not.toBe(ACCOUNT_NUMBER);
      expect(out).not.toContain(ACCOUNT_NUMBER);
    }

    // And through the async path, with the provider unreachable.
    const out = await resolveRecipientBankName({
      bankCode: "000013",
      clientSupplied: undefined,
      loadBanks: async () => {
        throw new Error("9PSB unreachable");
      },
    });
    expect(out).not.toBe(ACCOUNT_NUMBER);
    expect(out).toBe(bankCodePlaceholder("000013"));
  });

  it("refuses a digits-only name even when a client sends one", () => {
    /*
     * The guard that matters if a client is ever wrong the way the server used to be. Checked on
     * "contains no letters" rather than "looks like a NUBAN", because a ten-digit test would accept
     * `11000113035` and `110-001-1303` — the same mistake wearing a hat.
     */
    for (const digits of [ACCOUNT_NUMBER, "11000113035", "110-001-1303", "0123456789", "  1234  "]) {
      expect(pickBankName("999999", [], digits)).toBe(bankCodePlaceholder("999999"));
    }
  });

  it("refuses a digits-only name arriving in the PROVIDER's list too", () => {
    /*
     * `parseBankList` already drops entries with no name, so this cannot fire today. It is asserted
     * because the contract is "never returns something that is not a name", and a contract that
     * relies on a filter three modules away staying correct is not a contract.
     */
    expect(pickBankName("000013", [{ code: "000013", name: "1100011303" }], undefined)).toBe(
      bankCodePlaceholder("000013"),
    );
  });

  it("never coerces a non-string into a bank name", () => {
    /*
     * `req.body.bankName` is request input and can be any JSON value. A `String(...)` coercion
     * would have printed "[object Object]" or a bare number onto a receipt.
     */
    for (const junk of [1100011303, { bank: "GTB" }, ["GTB"], true, null]) {
      const out = pickBankName("000013", [], junk);
      expect(out).toBe(bankCodePlaceholder("000013"));
      expect(out).not.toContain("object");
    }
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 3. THE CLIENT HINT, AND THE LAST RESORT
// ════════════════════════════════════════════════════════════════════════════

describe("when the provider's list cannot answer", () => {
  it("falls back to the client's name if it could be a name", () => {
    expect(pickBankName("000099", [], "Kuda Microfinance Bank")).toBe("Kuda Microfinance Bank");
    // Unknown code against a populated list is the same situation.
    expect(pickBankName("000099", BANKS, "Kuda Microfinance Bank")).toBe("Kuda Microfinance Bank");
  });

  it("falls back to the labelled bank code, not to 'Unknown bank'", () => {
    /*
     * The bank is not unknown — its NAME is. The code identifies the destination institution and is
     * what support needs in order to look it up, and "Bank code 000099" cannot be misread as an
     * account number, which is the entire confusion being removed.
     */
    expect(pickBankName("000099", [], undefined)).toBe("Bank code 000099");
    expect(pickBankName("000099", [], "   ")).toBe("Bank code 000099");
  });

  it("normalises whitespace and caps the length", () => {
    /*
     * Not cosmetic. These strings are rendered into HTML email, where a newline inside a table cell
     * is invisible and renders differently per client — so the stored value and every printed copy
     * of it must already agree. The cap is because the fallback accepts client input into a NOT NULL
     * column that appears on a receipt.
     */
    expect(pickBankName("000099", [], " Guaranty  Trust\n\nBank ")).toBe("Guaranty Trust Bank");
    const long = pickBankName("000099", [], "B".repeat(MAX_BANK_NAME_CHARS + 50));
    expect(long.length).toBe(MAX_BANK_NAME_CHARS);
  });
});

describe("resolving cannot break a transfer", () => {
  it("survives the bank list throwing", async () => {
    await expect(
      resolveRecipientBankName({
        bankCode: "000013",
        clientSupplied: "Guaranty Trust Bank",
        loadBanks: async () => {
          throw new Error("token expired");
        },
      }),
    ).resolves.toBe("Guaranty Trust Bank");
  });

  it("survives the bank list being empty, and does not treat empty as 'no such bank'", async () => {
    /*
     * `getBanks` deliberately returns `[]` rather than throwing when 9PSB's reply is unparseable,
     * and deliberately does not cache it. An empty list must therefore mean "no answer available"
     * — degrade to the hint — and never "this bank does not exist", which would be grounds to
     * reject a transfer.
     */
    await expect(
      resolveRecipientBankName({
        bankCode: "000013",
        clientSupplied: "Guaranty Trust Bank",
        loadBanks: async () => [],
      }),
    ).resolves.toBe("Guaranty Trust Bank");
  });

  it("survives the loader resolving to null", async () => {
    await expect(
      resolveRecipientBankName({
        bankCode: "000013",
        clientSupplied: undefined,
        loadBanks: async () => null as unknown as [],
      }),
    ).resolves.toBe(bankCodePlaceholder("000013"));
  });

  it("uses the list when it is available", async () => {
    await expect(
      resolveRecipientBankName({ bankCode: "000014", loadBanks: async () => BANKS }),
    ).resolves.toBe("Access Bank");
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 4. THE ROUTE NO LONGER HAS THE FALLBACK — from source
// ════════════════════════════════════════════════════════════════════════════

/** routes.ts with comments removed. */
function routesCode(): string {
  const src = fs.readFileSync(
    path.join(import.meta.dirname, "..", "..", "routes", "routes.ts"),
    "utf8",
  );
  /*
   * Comments stripped FIRST, and this is not optional here: the explanatory notes added beside each
   * of the four fixed sites quote the old `req.body.bankName || accountNumber` expression while
   * describing it. An unstripped search finds the prose and reports the defect as still present.
   */
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

describe("the external transfer route", () => {
  it("resolves the bank name from the bank code", () => {
    const code = routesCode();
    expect(code).toContain("resolveRecipientBankName({");
    expect(code).toContain("loadBanks: transfers.getBanks");
    // The client's value is passed as a hint, under a name that says so.
    expect(code).toContain("clientSupplied: req.body.bankName");
  });

  it("has no bank-name-to-account-number fallback left anywhere", () => {
    /*
     * All four sites at once, by searching for the shape rather than the line numbers: any
     * `bankName` reference coalescing into `accountNumber`. There were four, and three of them were
     * downstream of the first, so fixing only the assignment would have left the receipt and the
     * beneficiary write ready to reintroduce it.
     */
    const code = routesCode();
    const offenders = [...code.matchAll(/bankName[^\n]*?(?:\|\||\?\?)\s*accountNumber/g)].map(
      (m) => m[0],
    );
    expect(offenders, `bank name still falls back to an account number: ${offenders.join(" | ")}`)
      .toEqual([]);
  });

  it("stores the resolved name on the transfer row and the beneficiary", () => {
    const code = routesCode();
    expect(code).toContain("recipientBankName: bankName");
    // Both halves of the upsert — the insert and the conflict update.
    const beneficiaryWrites = [...code.matchAll(/bankName,\s*transferType: "external"/g)];
    expect(beneficiaryWrites.length, "expected the insert AND the conflict update").toBe(2);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 5. RECEIPTS WRITTEN BEFORE THE FIX
// ════════════════════════════════════════════════════════════════════════════

describe("isNotABankName", () => {
  it("rejects everything that is not a name", () => {
    for (const bad of [ACCOUNT_NUMBER, "", "   ", "1234567890", "0123456789", null, undefined]) {
      expect(isNotABankName(bad as string | null | undefined)).toBe(true);
    }
  });

  it("accepts real names, including ones carrying digits", () => {
    for (const good of ["Guaranty Trust Bank", "9 Payment Service Bank", "Bank code 000013"]) {
      expect(isNotABankName(good)).toBe(false);
    }
  });
});

describe("the emailed receipt", () => {
  /*
   * Imported lazily and inside the test, because `email.ts` pulls in the provider send path at
   * module load. The templates themselves are pure string builders.
   */
  const html = async (bankName: string) => {
    const email = await import("../../email.js");
    return email.bankTransferEmailHtml({
      firstName: "Godson",
      amount: 100,
      fee: 50,
      accountName: "FATAI GANIU",
      bankName,
      accountNumber: ACCOUNT_NUMBER,
      narration: "Transfer to FATAI GANIU",
      newBalance: 1_000,
      transactionId: 164,
    });
  };

  it("prints a real bank name", async () => {
    const out = await html("Guaranty Trust Bank");
    expect(out).toContain("Recipient bank");
    expect(out).toContain("Guaranty Trust Bank");
  });

  it("does NOT print an account number as the bank, for a row written before the fix", async () => {
    /*
     * The exact reported receipt. `bank_transfers.recipient_bank_name` is a settled record on a
     * financial row and is deliberately not rewritten, so the guard is at render time — and both
     * places the value reaches must be covered, the detail row and the inbox preheader.
     */
    const out = await html(ACCOUNT_NUMBER);
    expect(out).not.toContain("Recipient bank");
    // The masked form is still there; only the full number is gone.
    expect(out).toContain("1303");
    expect(out).not.toContain(ACCOUNT_NUMBER);
  });

  it("keeps the masked account number row either way", async () => {
    for (const name of ["Guaranty Trust Bank", ACCOUNT_NUMBER]) {
      expect(await html(name)).toContain("Account number");
    }
  });
});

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

const BANKS = [
  { code: "000013", name: "Guaranty Trust Bank" },
  { code: "000014", name: "Access Bank" },
  { code: "120001", name: "9 Payment Service Bank" },
];

const ACCOUNT_NUMBER = "1100011303";

describe("the name comes from the bank code", () => {
  it("resolves from the provider's list", () => {
    expect(pickBankName("000013", BANKS)).toBe("Guaranty Trust Bank");
    expect(pickBankName("120001", BANKS)).toBe("9 Payment Service Bank");
  });

  it("prefers the provider's list over whatever the client claimed", () => {
    expect(pickBankName("000013", BANKS, "Some Other Bank")).toBe("Guaranty Trust Bank");
  });

  it("matches the code regardless of casing or surrounding space", () => {
    expect(pickBankName("  000013  ", BANKS)).toBe("Guaranty Trust Bank");
    expect(pickBankName("PulsePay", [{ code: "pulsepay", name: "PulsePay" }])).toBe("PulsePay");
  });
});

describe("an account number is never the answer", () => {
  it("does not return it for the mobile app's payload, whatever the bank list says", async () => {
    const cases: Array<readonly { code: string; name: string }[]> = [BANKS, []];
    for (const banks of cases) {
      const out = pickBankName("000013", banks, undefined);
      expect(out).not.toBe(ACCOUNT_NUMBER);
      expect(out).not.toContain(ACCOUNT_NUMBER);
    }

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
    for (const digits of [ACCOUNT_NUMBER, "11000113035", "110-001-1303", "0123456789", "  1234  "]) {
      expect(pickBankName("999999", [], digits)).toBe(bankCodePlaceholder("999999"));
    }
  });

  it("refuses a digits-only name arriving in the PROVIDER's list too", () => {
    expect(pickBankName("000013", [{ code: "000013", name: "1100011303" }], undefined)).toBe(
      bankCodePlaceholder("000013"),
    );
  });

  it("never coerces a non-string into a bank name", () => {
    for (const junk of [1100011303, { bank: "GTB" }, ["GTB"], true, null]) {
      const out = pickBankName("000013", [], junk);
      expect(out).toBe(bankCodePlaceholder("000013"));
      expect(out).not.toContain("object");
    }
  });
});

describe("when the provider's list cannot answer", () => {
  it("falls back to the client's name if it could be a name", () => {
    expect(pickBankName("000099", [], "Kuda Microfinance Bank")).toBe("Kuda Microfinance Bank");
    expect(pickBankName("000099", BANKS, "Kuda Microfinance Bank")).toBe("Kuda Microfinance Bank");
  });

  it("falls back to the labelled bank code, not to 'Unknown bank'", () => {
    expect(pickBankName("000099", [], undefined)).toBe("Bank code 000099");
    expect(pickBankName("000099", [], "   ")).toBe("Bank code 000099");
  });

  it("normalises whitespace and caps the length", () => {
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

function routesCode(): string {
  const src =
    fs.readFileSync(path.join(import.meta.dirname, "..", "..", "routes", "routes.ts"), "utf8") +
    "\n" +
    fs.readFileSync(path.join(import.meta.dirname, "..", "externalCore.ts"), "utf8");
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

describe("the external transfer route", () => {
  it("resolves the bank name from the bank code", () => {
    const code = routesCode();
    expect(code).toContain("resolveRecipientBankName({");
    expect(code).toContain("loadBanks: transfers.getBanks");
    expect(code).toContain("clientSupplied: req.body.bankName");
  });

  it("has no bank-name-to-account-number fallback left anywhere", () => {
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
    const beneficiaryWrites = [...code.matchAll(/bankName,\s*transferType: "external"/g)];
    expect(beneficiaryWrites.length, "expected the insert AND the conflict update").toBe(2);
  });
});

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
    const out = await html(ACCOUNT_NUMBER);
    expect(out).not.toContain("Recipient bank");
    expect(out).toContain("1303");
    expect(out).not.toContain(ACCOUNT_NUMBER);
  });

  it("keeps the masked account number row either way", async () => {
    for (const name of ["Guaranty Trust Bank", ACCOUNT_NUMBER]) {
      expect(await html(name)).toContain("Account number");
    }
  });
});

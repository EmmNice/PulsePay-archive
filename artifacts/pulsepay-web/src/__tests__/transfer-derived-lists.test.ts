import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = readFileSync(join(import.meta.dirname, "..", "pages", "Transfer.tsx"), "utf8");
const CODE = SRC.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

describe("the bank list is filtered once", () => {
  it("has a single memoised filteredBanks", () => {
    expect(CODE).toMatch(/const filteredBanks = useMemo\(/);
    expect(CODE).toMatch(/\}, \[banks, bankSearch\]\)/);
  });

  it("lowercases the search term once, outside the loop", () => {
    const at = CODE.indexOf("const filteredBanks = useMemo(");
    const body = CODE.slice(at, at + 400);
    expect(body).toMatch(/const needle = bankSearch\.trim\(\)\.toLowerCase\(\)/);
    expect(body).not.toMatch(/b\.name\.toLowerCase\(\)\.includes\(bankSearch\.toLowerCase\(\)\)/);
  });

  it("NEGATIVE CONTROL: the doubled filter expression is gone", () => {
    const doubled = CODE.match(/banks\s*\n?\s*\.filter\(b => !bankSearch/g) ?? [];
    expect(doubled).toHaveLength(0);
    expect(CODE).toMatch(/filteredBanks\.length === 0/);
  });

  it("returns the unfiltered array when there is no search term", () => {
    const at = CODE.indexOf("const filteredBanks = useMemo(");
    expect(CODE.slice(at, at + 400)).toMatch(/if \(!needle\) return banks;/);
  });
});

describe("beneficiaries are split once", () => {
  it("memoises both routes", () => {
    expect(CODE).toMatch(/const internalBeneficiaries = useMemo\(/);
    expect(CODE).toMatch(/const externalBeneficiaries = useMemo\(/);
  });

  it("defines the external-recipient predicate exactly once", () => {
    const occurrences = CODE.match(/b\.transferType !== "internal"/g) ?? [];
    expect(occurrences).toHaveLength(1);
  });

  it("defines the internal-recipient predicate exactly once", () => {
    const occurrences = CODE.match(/b\.transferType === "internal"/g) ?? [];
    expect(occurrences).toHaveLength(1);
  });
});

describe("the account-number suggestions are derived once", () => {
  it("memoises the prefix match", () => {
    expect(CODE).toMatch(/const accountNumberMatches = useMemo\(/);
    expect(CODE).toMatch(/\}, \[externalBeneficiaries, accountNumber\]\)/);
  });

  it("keeps the three-digit gate, so short prefixes do not list everyone", () => {
    const at = CODE.indexOf("const accountNumberMatches = useMemo(");
    expect(CODE.slice(at, at + 300)).toMatch(/accountNumber\.length < 3/);
  });

  it("the render body and onFocus both read the memo", () => {
    expect(CODE).toMatch(/accountNumberMatches\s*\n?\s*\.slice\(0, 5\)/);
    expect(CODE).toMatch(/setShowAccountSuggestions\(accountNumberMatches\.length > 0\)/);
  });

  it("onChange does NOT read the memo — it must match against the new value", () => {
    const at = CODE.indexOf("const val = e.target.value.replace");
    const handler = CODE.slice(at, at + 700);
    expect(handler).toMatch(/externalBeneficiaries\.filter\(b => b\.recipientAccountNumber\.startsWith\(val\)\)/);
    expect(handler).not.toContain("accountNumberMatches");
  });
});

describe("nothing shadows the memos", () => {
  it("no local const re-declares externalBeneficiaries", () => {
    const declarations = CODE.match(/const externalBeneficiaries\b/g) ?? [];
    expect(declarations).toHaveLength(1);
    expect(CODE).toMatch(/const externalBeneficiaries = useMemo\(/);
  });

  it("no local const re-declares internalBeneficiaries or filteredBanks", () => {
    expect((CODE.match(/const internalBeneficiaries\b/g) ?? [])).toHaveLength(1);
    expect((CODE.match(/const filteredBanks\b/g) ?? [])).toHaveLength(1);
  });

  it("useMemo is actually imported", () => {
    expect(CODE).toMatch(/^import \{[^}]*useMemo[^}]*\} from "react";/m);
  });
});

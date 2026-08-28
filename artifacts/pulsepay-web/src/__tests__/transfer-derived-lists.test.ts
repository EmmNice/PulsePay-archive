/**
 * Transfer.tsx derives each list once, not once per render.
 *
 * ## What was wrong
 *
 * The screen holds 27 pieces of `useState` and had **zero** `useMemo`. Every keystroke
 * anywhere on it — the amount field, the narration, the PIN — re-derived every list in
 * the render tree from scratch.
 *
 * This is not the usual "sprinkle memos and hope" complaint. Two specific expressions
 * were being evaluated **twice from identical source**, which is duplicated work by
 * construction rather than by suspicion:
 *
 *   1. The bank list was filtered to build the dropdown, then filtered AGAIN by the
 *      same expression purely to ask whether it was empty
 *      (`banks.filter(...).length === 0`). The 9PSB institution list runs to several
 *      hundred entries including microfinance banks, and the predicate called
 *      `bankSearch.toLowerCase()` *inside* the loop — once per bank, per pass, for a
 *      value that cannot change during it.
 *
 *   2. `beneficiaries.filter(b => b.transferType !== "internal")` appeared four times,
 *      and the account-number prefix match twice.
 *
 * ## Why this is a source-level test
 *
 * The value here is preventing the duplication coming back, and duplication is a
 * property of the source. A render-count test would need jsdom and a full component
 * mount, which this suite deliberately does not carry (see the note in
 * `vitest.config.ts`), and it would still not fail if someone reintroduced a second
 * identical filter — it would just be marginally slower.
 *
 * The one thing here that is genuinely a correctness trap, not a performance one, is the
 * shadowing case at the bottom.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = readFileSync(join(import.meta.dirname, "..", "pages", "Transfer.tsx"), "utf8");
/** Comments stripped: these are "must not appear" assertions about code. */
const CODE = SRC.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

describe("the bank list is filtered once", () => {
  it("has a single memoised filteredBanks", () => {
    expect(CODE).toMatch(/const filteredBanks = useMemo\(/);
    expect(CODE).toMatch(/\}, \[banks, bankSearch\]\)/);
  });

  it("lowercases the search term once, outside the loop", () => {
    /*
     * The old predicate called `bankSearch.toLowerCase()` per bank. With ~400 banks that
     * is ~400 redundant allocations per pass, twice per render, on every keystroke.
     */
    const at = CODE.indexOf("const filteredBanks = useMemo(");
    const body = CODE.slice(at, at + 400);
    expect(body).toMatch(/const needle = bankSearch\.trim\(\)\.toLowerCase\(\)/);
    expect(body).not.toMatch(/b\.name\.toLowerCase\(\)\.includes\(bankSearch\.toLowerCase\(\)\)/);
  });

  it("NEGATIVE CONTROL: the doubled filter expression is gone", () => {
    // The exact shape of the old duplication. Two identical walks of the list, the
    // second one only to ask a question the first already answered.
    const doubled = CODE.match(/banks\s*\n?\s*\.filter\(b => !bankSearch/g) ?? [];
    expect(doubled).toHaveLength(0);
    expect(CODE).toMatch(/filteredBanks\.length === 0/);
  });

  it("returns the unfiltered array when there is no search term", () => {
    // No allocation and no walk for the common case of an untouched search box.
    const at = CODE.indexOf("const filteredBanks = useMemo(");
    expect(CODE.slice(at, at + 400)).toMatch(/if \(!needle\) return banks;/);
  });
});

describe("beneficiaries are split once", () => {
  it("memoises both routes", () => {
    expect(CODE).toMatch(/const internalBeneficiaries = useMemo\(/);
    expect(CODE).toMatch(/const externalBeneficiaries = useMemo\(/);
  });

  /*
   * Matched on `b.transferType`, with the parameter prefix, NOT on `transferType` alone.
   *
   * The bare name is also a piece of component state — the internal/external mode the
   * customer is in — and it appears a dozen times for that entirely unrelated purpose
   * (`if (transferType === "internal") setInternalAmount(...)` and so on). A test counting
   * the bare string reports 13 and proves nothing about beneficiary filtering.
   */
  it("defines the external-recipient predicate exactly once", () => {
    /*
     * Four copies of this predicate was not only repeated work, it was four places for
     * the definition of "external recipient" to drift apart. Now one.
     */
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
    /*
     * A correctness point, not a performance one, and the reason this handler still
     * filters inline.
     *
     * `accountNumberMatches` depends on `accountNumber` state. `onChange` runs BEFORE
     * the `setAccountNumber(val)` it just queued has been applied, so reading the memo
     * there would decide the dropdown from the PREVIOUS keystroke — wrong by one
     * character, on every character. It filters `externalBeneficiaries` (memoised)
     * against `val` (current) instead.
     */
    const at = CODE.indexOf("const val = e.target.value.replace");
    const handler = CODE.slice(at, at + 700);
    expect(handler).toMatch(/externalBeneficiaries\.filter\(b => b\.recipientAccountNumber\.startsWith\(val\)\)/);
    expect(handler).not.toContain("accountNumberMatches");
  });
});

describe("nothing shadows the memos", () => {
  it("no local const re-declares externalBeneficiaries", () => {
    /*
     * This one actually bit during the change. A block in the render tree declared
     * `const externalBeneficiaries = beneficiaries.filter(...)` — the same NAME as the
     * memo — which shadowed it. The memo would have appeared to be in use while being
     * silently bypassed, and the list walked again on every render.
     *
     * A shadowed memo is worse than no memo: it looks like the optimisation is there.
     */
    const declarations = CODE.match(/const externalBeneficiaries\b/g) ?? [];
    expect(declarations).toHaveLength(1);
    expect(CODE).toMatch(/const externalBeneficiaries = useMemo\(/);
  });

  it("no local const re-declares internalBeneficiaries or filteredBanks", () => {
    expect((CODE.match(/const internalBeneficiaries\b/g) ?? [])).toHaveLength(1);
    expect((CODE.match(/const filteredBanks\b/g) ?? [])).toHaveLength(1);
  });

  it("useMemo is actually imported", () => {
    // Otherwise the above would be a reference error at runtime rather than a slow render.
    expect(CODE).toMatch(/^import \{[^}]*useMemo[^}]*\} from "react";/m);
  });
});

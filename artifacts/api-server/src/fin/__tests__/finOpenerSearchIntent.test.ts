import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

import { searchTermInQuestion } from "../transactionSearch";

function openersFrom(relPath: string): string[] {
  const source = fs.readFileSync(path.join(__dirname, "..", "..", "..", "..", relPath), "utf8");
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  return [...code.matchAll(/prompts:\s*\[([^\]]*)\]/g)].flatMap((m) =>
    [...m[1].matchAll(/["'`]([^"'`]+)["'`]/g)].map((q) => q[1]),
  );
}

const MOBILE = openersFrom("pulsepay-mobile/lib/aiLogic.ts");
const WEB = openersFrom("pulsepay-web/src/pages/MoneyAI.tsx");

describe("the openers were actually found", () => {
  it("reads a plausible number from each client", () => {
    expect(MOBILE.length).toBeGreaterThanOrEqual(8);
    expect(WEB.length).toBeGreaterThanOrEqual(8);
  });

  it("ships the same openers on both clients", () => {
    expect([...MOBILE].sort()).toEqual([...WEB].sort());
  });

  it("includes the search-discovery group", () => {
    expect(MOBILE).toContain("Help me find a payment I made");
    expect(MOBILE).toContain("What happened to my failed payment?");
  });
});

describe("no opener parses to a search term", () => {
  it.each(MOBILE)("%s → no term", (opener) => {
    expect(
      searchTermInQuestion(opener),
      `The opener "${opener}" parses to a search term, so tapping it would search the ledger ` +
        `for the opener's own words. Openers must be term-free: they exist to make Fin ASK for ` +
        `the wording, and the customer's reply is what triggers the search.`,
    ).toBeNull();
  });
});

describe("but the customer's reply to those openers does parse", () => {
  it.each([
    ["school fees", "find the transaction with remark school fees"],
    ["landlord balance", "the narration was landlord balance"],
    ["generator repair", "it said generator repair"],
  ])("a follow-up naming %s is searchable", (expected, reply) => {
    expect(searchTermInQuestion(reply)).toBe(expected);
  });
});

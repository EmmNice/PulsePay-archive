/**
 * The suggested openers and the search parser have to agree.
 *
 * ## The trap
 *
 * Both clients show tappable opener prompts, sent verbatim as the customer's message. Add a
 * "Find" opener naively — "Find a transaction by its remark" — and `searchTermInQuestion`
 * extracts the phrase **"by its remark"**, the route searches the ledger for those words, and
 * Fin reports, accurately and uselessly, that the customer has no transaction matching them.
 * The screen would make a promise the backend answers wrongly, which is exactly what
 * `aiLogic.ts`'s own docblock warns about.
 *
 * The openers are therefore deliberately TERM-FREE. They must parse to `null`, so the prompt
 * takes its no-search branch and instructs Fin to ask what the remark said. The customer's
 * answer is the message that actually triggers the search.
 *
 * This file pins that: the exact opener strings both clients ship must not produce a term.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

import { searchTermInQuestion } from "../transactionSearch";

/** The openers, read from the clients so they cannot drift away from this assertion. */
function openersFrom(relPath: string): string[] {
  const source = fs.readFileSync(path.join(__dirname, "..", "..", "..", "..", relPath), "utf8");
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  // Every opener is a quoted string inside a `prompts: [...]` array.
  return [...code.matchAll(/prompts:\s*\[([^\]]*)\]/g)].flatMap((m) =>
    [...m[1].matchAll(/["'`]([^"'`]+)["'`]/g)].map((q) => q[1]),
  );
}

const MOBILE = openersFrom("pulsepay-mobile/lib/aiLogic.ts");
const WEB = openersFrom("pulsepay-web/src/pages/MoneyAI.tsx");

describe("the openers were actually found", () => {
  it("reads a plausible number from each client", () => {
    // A regex that silently matched nothing would make every assertion below vacuous.
    expect(MOBILE.length).toBeGreaterThanOrEqual(8);
    expect(WEB.length).toBeGreaterThanOrEqual(8);
  });

  it("ships the same openers on both clients", () => {
    /*
     * They are two hand-maintained copies of one list. Drift means one platform offers a
     * capability the other hides, and this is the cheapest place to notice.
     */
    expect([...MOBILE].sort()).toEqual([...WEB].sort());
  });

  it("includes the search-discovery group", () => {
    expect(MOBILE).toContain("Help me find a payment I made");
    expect(MOBILE).toContain("What happened to my failed payment?");
  });
});

describe("no opener parses to a search term", () => {
  it.each(MOBILE)("%s → no term", (opener) => {
    /*
     * The load-bearing assertion. An opener that yields a term makes Fin search for the
     * screen's own wording and answer "nothing found" to a question the customer never asked.
     */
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
    /*
     * The other half of the contract. If the openers are term-free AND ordinary follow-ups do
     * not parse either, the capability is unreachable in practice.
     */
    expect(searchTermInQuestion(reply)).toBe(expected);
  });
});

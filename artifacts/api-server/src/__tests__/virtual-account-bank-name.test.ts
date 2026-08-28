/**
 * One bank name per account, decided by the server.
 *
 * ## What was wrong
 *
 * Reported as "why am I getting Wema Bank in the app while I am getting the real one
 * on the web app?" — the two clients showed different institutions for the same
 * account number. On a funding account that is the worst possible disagreement: the
 * bank name is what a customer reads out to whoever is about to send them money.
 *
 * Two independent causes.
 *
 * **The row went out raw.** The provisioning provider appends environment markers off
 * production — "Wema Bank (Dev)" and similar. `presentableBankName` existed to strip
 * them but was only wired into the statement PDF, so a customer's statement said one
 * thing and both apps said another.
 *
 * **Each client chose its own field.** The row carries a `bankName` column AND an
 * `allAccounts` JSON array. Web parsed the array and rendered entries from it; mobile
 * read the column. On any account provisioned by an earlier provider that returned
 * several partner banks, those disagree — and both apps were confident.
 *
 * On top of that, web's FundWallet actively *preferred* a Wema account:
 *
 *     const wemaAccounts = accounts.filter(a =>
 *       a.bankName?.toLowerCase().includes("wema") || a.bankCode === "035");
 *     const displayAccounts = wemaAccounts.length > 0 ? wemaAccounts : accounts;
 *
 * left over from a Wema-issued provider, and the same defect already recorded in
 * `docs/design/02-design-system.md` §9: "9PSB is the sole issuing bank ... A customer
 * funding from another app would have been sent to the wrong institution."
 *
 * ## What is pinned here
 *
 * That the normalisation happens at the API boundary — not in either client — and
 * that no client re-decides it.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// `statements.ts` -> `db.ts` refuses to load without one. Same line as
// statement-fidelity.test.ts; the connection is never opened.
process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const ROUTES = readFileSync(join(import.meta.dirname, "..", "routes", "routes.ts"), "utf8");

/** Source with comments removed, so a comment quoting removed code cannot satisfy — or
 *  falsely fail — an assertion about what the code now does. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}

/**
 * Imported dynamically, as `statement-fidelity.test.ts` does.
 *
 * `statements.ts` pulls in `db.ts`, which refuses to load without a database
 * configured. A top-level import would therefore make this file fail for a reason
 * that has nothing to do with bank names.
 */
async function loadPresentableBankName() {
  const mod = await import("../statements.js");
  return mod.presentableBankName;
}

/** The GET /api/virtual-account handler only. */
function virtualAccountHandler(): string {
  const at = ROUTES.indexOf('app.get("/api/virtual-account"');
  expect(at).toBeGreaterThan(-1);
  const end = ROUTES.indexOf('app.post("/api/virtual-account/create"', at);
  expect(end).toBeGreaterThan(at);
  return ROUTES.slice(at, end);
}

describe("environment markers never reach a customer", () => {
  it.each([
    ["Wema Bank (Dev)", "Wema Bank"],
    ["Wema Bank [STAGING]", "Wema Bank"],
    ["9PSB (sandbox)", "9PSB"],
    ["Providus Bank - test", "Providus Bank"],
  ])("strips %s to %s", async (raw, expected) => {
    const presentableBankName = await loadPresentableBankName();
    expect(presentableBankName(raw)).toBe(expected);
  });

  it.each([
    ["9PSB"],
    ["Wema Bank"],
    ["Development Bank of Nigeria"],
  ])("leaves a real name alone: %s", async (name) => {
    const presentableBankName = await loadPresentableBankName();
    // "Development" must not be mistaken for a "dev" marker.
    expect(presentableBankName(name)).toBe(name);
  });
});

describe("GET /api/virtual-account decides the bank name", () => {
  it("normalises the bankName column before responding", () => {
    expect(virtualAccountHandler()).toContain("bankName: presentableBankName(va.bankName ?? null)");
  });

  it("normalises every entry in allAccounts too, not just the column", () => {
    /*
     * The column alone is not enough: web renders from the parsed array, so cleaning
     * only the column would leave the two clients disagreeing exactly as before.
     */
    const handler = virtualAccountHandler();
    expect(handler).toContain("allAccounts");
    expect(handler).toMatch(/parsed\.map\([\s\S]{0,120}presentableBankName/);
  });

  it("does not respond with the raw row", () => {
    // `res.json(va)` was the bug. It must spread and override.
    const handler = virtualAccountHandler();
    expect(handler).not.toMatch(/res\.json\(va\)\s*;/);
    expect(handler).toContain("...va,");
  });

  it("survives an unparseable allAccounts rather than 500ing", () => {
    // A malformed legacy row should degrade to "no extra accounts", not an error.
    expect(virtualAccountHandler()).toMatch(/catch\s*\{/);
  });
});

describe("no client re-decides which bank to show", () => {
  it("web's FundWallet no longer prefers a Wema account", () => {
    const web = stripComments(
      readFileSync(
        join(import.meta.dirname, "..", "..", "..", "pulsepay-web", "src", "pages", "FundWallet.tsx"),
        "utf8",
      ),
    );
    // Comments are stripped first: the note explaining the removal quotes the old
    // filter verbatim, and that quotation must not be read as live code either way.
    expect(web).not.toMatch(/accounts\.filter\([^)]*wema/i);
    expect(web).not.toMatch(/bankCode === "035"/);
    expect(web).toContain("const displayAccounts = accounts;");
  });

  it("neither client hardcodes an issuing bank name", () => {
    /*
     * The hardcoded "Wema Bank" labels were removed once already (design-system doc
     * §9). This stops them coming back in either app — a bank name must always be a
     * value the server sent, never a literal in a component.
     */
    for (const rel of [
      ["..", "..", "..", "pulsepay-web", "src", "pages", "FundWallet.tsx"],
      ["..", "..", "..", "pulsepay-web", "src", "features", "onboarding", "AccountState.tsx"],
      ["..", "..", "..", "pulsepay-mobile", "components", "BalanceCard.tsx"],
      ["..", "..", "..", "pulsepay-mobile", "app", "add-money.tsx"],
    ]) {
      // Allow the word inside a comment explaining the removal; disallow it in JSX
      // text or a string literal that could render.
      const withoutComments = stripComments(readFileSync(join(import.meta.dirname, ...rel), "utf8"));
      expect(withoutComments).not.toMatch(/["'>]\s*Wema/i);
    }
  });
});

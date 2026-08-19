/**
 * No third-party provider is named in anything a customer reads.
 *
 * ## What was wrong
 *
 * The customer's relationship is with PulsePay. Screens nonetheless named the
 * companies behind it — "Banking services provided by 9 Payment Service Bank" in
 * the account footer, "Secured by Flutterwave" under the card form, "USD cards are
 * powered by Allawee" on the card pricing note, and "9 Payment Service Bank" as the
 * hardcoded fallback wherever a bank name had not loaded yet. None of it is
 * actionable for the customer, and it advertises vendors we may replace.
 *
 * Generic, role-based wording replaces it: "a licensed financial institution", "our
 * licensed banking partner", "Partner Bank" as a fallback label.
 *
 * ## What this test deliberately allows
 *
 *   - COMMENTS. The real provider names are engineering facts and the comments must
 *     keep stating them — a comment saying "9PSB's name enquiry requires the bank
 *     code" is the reason a piece of code exists. Genericising those would destroy
 *     the only record of why the code is shaped the way it is.
 *   - Identifiers and API paths: `allaweeStatus`, `/api/flutterwave/initialize`.
 *     Renaming those would be a migration, not a copy change, and the customer
 *     never sees them.
 *   - Test files and `docs/`, for the same reason as comments.
 *
 * A REAL bank name returned by the provider for a real account is also allowed and
 * expected: that is the customer's own bank, it appears on their statement, and it
 * is rendered as given. Only the hardcoded fallbacks changed.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const WEB_SRC = join(import.meta.dirname, "..");
const MOBILE = join(import.meta.dirname, "..", "..", "..", "pulsepay-mobile");

const TREES = [
  { app: "web", root: WEB_SRC },
  { app: "mobile", root: join(MOBILE, "app") },
  { app: "mobile", root: join(MOBILE, "components") },
];

const VENDORS = ["9PSB", "9 Payment Service Bank", "Allawee", "Flutterwave"];

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__" || entry.name === "node_modules") continue;
      sourceFiles(full, out);
      continue;
    }
    if (!/\.tsx?$/.test(entry.name)) continue;
    if (/\.test\.tsx?$/.test(entry.name)) continue;
    out.push(full);
  }
  return out;
}

/**
 * The parts of a file a customer could conceivably read.
 *
 * Comments go first, then imports, then anything that is plainly a URL or an API
 * route rather than prose. What is left is JSX text, string literals and template
 * literals — the places rendered copy actually lives.
 */
function renderedText(file: string): string {
  return readFileSync(file, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/.*$/gm, "$1")
    .replace(/^import[\s\S]*?from\s+["'][^"']+["'];?$/gm, " ")
    // Route and URL literals: `"/api/flutterwave/initialize"`, `https://…`.
    .replace(/["'`](?:https?:)?\/[^"'`\n]*["'`]/g, '""');
}

describe.each(TREES)("$app: $root", ({ root }) => {
  const files = sourceFiles(root);

  it("has files to check (a silently empty sweep would pass forever)", () => {
    expect(files.length).toBeGreaterThan(10);
  });

  it.each(VENDORS)("names no provider called %s in rendered copy", (vendor) => {
    // Word-bounded so `allaweeStatus` (a data field) and `flw_ref` style
    // identifiers are not mistaken for customer-facing prose.
    const pattern = new RegExp(`\\b${vendor.replace(/\s+/g, "\\s+")}\\b`, "i");
    const offenders = files.filter((f) => pattern.test(renderedText(f)));
    expect(offenders.map((f) => f.slice(f.indexOf("artifacts")))).toEqual([]);
  });
});

describe("the replacements are actually in place", () => {
  /*
   * Asserted individually because "no vendor name" is satisfiable by deleting the
   * sentence altogether, and each of these sentences is load-bearing: the footer
   * carries the licensing statement, the card form carries the security statement,
   * and the account rows need SOME bank label when the provider record has not
   * arrived.
   */
  it("the account footer still states that a licensed institution holds the money", () => {
    const services = readFileSync(join(WEB_SRC, "pages", "Services.tsx"), "utf8");
    expect(services).toContain("PulsePay · Powered by a licensed financial institution");
  });

  it("the card form still states the payment is secured", () => {
    const addFunds = readFileSync(join(WEB_SRC, "pages", "AddFunds.tsx"), "utf8");
    expect(addFunds).toContain("Secured payment · 256-bit SSL encryption");
    expect(addFunds).toContain("Instant funding — all Nigerian cards accepted");
  });

  it("a missing bank name falls back to a generic label, not a vendor", () => {
    for (const [dir, file] of [
      ["features/onboarding", "AccountState.tsx"],
      ["pages", "Dashboard.tsx"],
      ["pages", "FundWallet.tsx"],
    ] as const) {
      const source = readFileSync(join(WEB_SRC, dir, file), "utf8");
      expect(source).toContain('|| "Partner Bank"');
    }
  });

  it("still renders the provider's real bank name when there is one", () => {
    // The fallback is only a fallback. Losing this would mean showing "Partner
    // Bank" where the customer's actual bank should be.
    const dashboard = readFileSync(join(WEB_SRC, "pages", "Dashboard.tsx"), "utf8");
    expect(dashboard).toContain("virtualAccount?.bankName ||");
    const accountState = readFileSync(
      join(WEB_SRC, "features", "onboarding", "AccountState.tsx"),
      "utf8",
    );
    expect(accountState).toContain("account?.bankName ||");
  });
});

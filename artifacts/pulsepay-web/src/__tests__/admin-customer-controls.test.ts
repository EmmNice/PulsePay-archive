/**
 * Browsing customers and restricting one are different jobs.
 *
 * Reported as: "user management shouldn't be where we can access them like debit
 * restriction and the rest — user management should be where we can see our users, then
 * another section where we can put their account number, their profile shows up, then we
 * can manage restrictions and other things."
 *
 * The concern underneath it is real. Suspend, wallet debit and "Save Permissions" sat on
 * the screen an admin opens most often and with the least intent — one click from a browse.
 * Access Control in particular posts all six service flags at once, so an admin who opened
 * a restricted customer out of curiosity and pressed Save re-enabled everything.
 *
 * These assertions are against the source because there is no admin harness in this
 * package. That is a real limitation — they cannot prove the desk *works* — but the thing
 * most worth guarding is a boundary, and a boundary is exactly what source can show: the
 * destructive controls must not appear in the directory's markup at all.
 */

import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), "utf8");
const ADMIN = read("src/pages/Admin.tsx");

/** Comments quote the old arrangement, so negative assertions must ignore them. */
const codeOnly = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

/** The markup for one tab: from its `{tab === "x" && (` to the start of the next tab. */
const tabBlock = (id: string): string => {
  const start = ADMIN.indexOf(`{tab === "${id}" && (`);
  expect(start, `tab block ${id} not found`).toBeGreaterThan(-1);
  const next = ADMIN.slice(start + 10).search(/\{tab === "[a-z-]+" && \(/);
  return codeOnly(next === -1 ? ADMIN.slice(start) : ADMIN.slice(start, start + 10 + next));
};

/** Every control that changes something about a customer. */
const DESTRUCTIVE = [
  "admin-balance-submit",
  "admin-balance-credit",
  "admin-balance-debit",
  "admin-suspend-btn",
  "admin-unsuspend-btn",
  "admin-permissions-save",
  "admin-restriction-reason",
  "admin-trigger-pin-reset-btn",
  "admin-unblock-btn",
  "admin-unlock-login-btn",
  "admin-clear-device-btn",
  "admin-kyc-tier-0",
  "rbac-toggle-",
  "admin-unlock-name-edit",
  "admin-revoke-name-edit",
];

describe("the Users tab is a directory, not a control panel", () => {
  const users = tabBlock("users");

  for (const testid of DESTRUCTIVE) {
    it(`does not render ${testid}`, () => {
      expect(users).not.toContain(testid);
    });
  }

  it("still does the job of a directory", () => {
    expect(users).toContain("admin-users-search");
    expect(users).toContain("btn-export-users-csv");
    // The row that opens a customer.
    expect(users).toContain("navigateToUser(u.id)");
  });

  it("still shows the customer's record, read-only", () => {
    // Removing the controls must not have removed the ability to look at somebody.
    expect(users).toContain("renderCustomerDetail(false)");
  });
});

describe("the Account Controls desk is where a customer is acted on", () => {
  const controls = tabBlock("customer-controls");

  it("is reached by account number, which is what a customer can actually tell you", () => {
    expect(controls).toContain("input-controls-account");
    expect(controls).toContain("btn-controls-lookup");
  });

  it("renders the same record as the directory, with the actions turned on", () => {
    expect(controls).toContain("renderCustomerDetail(true)");
  });

  it("is registered as a real tab, or it is unreachable", () => {
    // A block that renders on `tab === "customer-controls"` does nothing unless the id is in
    // the union, the tabs array and a nav group.
    expect(ADMIN).toContain('"customer-controls"');
    expect(ADMIN).toContain('{ key: "customer-controls", label: "Account Controls"');
    expect(ADMIN).toMatch(/label: "Customers", items: tabs\.filter\(t => \[[^\]]*"customer-controls"/);
  });

  it("says nothing is open rather than showing a stale customer", () => {
    expect(controls).toContain("No customer open");
  });
});

describe("the controls exist once, not once per tab", () => {
  it("renderCustomerDetail is the single implementation", () => {
    /*
     * The point of the parameter. Two copies of this markup would mean two copies of the
     * masking, the reveal step-up and the `SUPER_ADMIN_ID` guards — and the copy that
     * forgot one would be the vulnerability.
     */
    const definitions = ADMIN.match(/const renderCustomerDetail = /g) ?? [];
    expect(definitions).toHaveLength(1);
    expect(ADMIN).toContain("if (!userDetail) return null;");
  });

  it("gates the actions on withControls", () => {
    expect(ADMIN).toContain("{withControls && (");
  });

  it("keeps the super-admin guards on the actions", () => {
    // The server enforces this too (isBootstrapSuperAdmin), but losing the client guard in a
    // move would put buttons on screen that can only ever fail.
    const fn = ADMIN.slice(
      ADMIN.indexOf("const renderCustomerDetail = "),
      ADMIN.indexOf('{tab === "users" && ('),
    );
    expect(fn).toContain("userDetail.user?.id !== SUPER_ADMIN_ID");
  });

  it("keeps the masked-by-default contact reveal", () => {
    expect(ADMIN).toContain("button-reveal-contact");
    expect(ADMIN).toContain("/reveal-contact");
  });

  it("offers a way from the directory to the desk", () => {
    // Otherwise an agent who found the customer by name has to re-find them by account
    // number, which is friction that gets solved by putting the controls back.
    expect(ADMIN).toContain("btn-open-customer-controls");
    expect(ADMIN).toContain('navigateToTab("customer-controls")');
  });
});

describe("the Access Control hydration is still in place", () => {
  it("loads the customer's real permissions before the form can be saved", () => {
    /*
     * This effect is why pressing Save no longer re-enables every service on a restricted
     * customer. It is easy to lose in a refactor of this size and its absence is silent —
     * the boxes just show all-ticked, which looks like an unrestricted customer.
     */
    expect(ADMIN).toContain("canBuyAirtime: detailUser.canBuyAirtime !== false");
    expect(ADMIN).toContain("setRestrictionReason(detailUser.restrictionReason ?? \"\")");
  });
});

describe("the lookup resolves before it acts", () => {
  it("only queries on a complete ten-digit number", () => {
    // Resolving per keystroke would fire nine lookups on the way to a ten-digit number, and
    // the ninth is somebody else's account.
    expect(ADMIN).toContain("enabled: lookupSubmitted.length === 10");
  });

  it("clears the open customer before a new lookup", () => {
    /*
     * Without this a failed lookup leaves the PREVIOUS customer's controls on screen
     * underneath a freshly typed account number — the exact conditions for restricting the
     * wrong person.
     */
    const fn = ADMIN.slice(ADMIN.indexOf("const submitLookup = "), ADMIN.indexOf("const renderCustomerDetail"));
    expect(fn).toContain("setSelectedUserId(null)");
    expect(fn.indexOf("setSelectedUserId(null)")).toBeLessThan(fn.indexOf("setLookupSubmitted(digits)"));
  });

  it("strips non-digits so a pasted number with spaces works", () => {
    expect(ADMIN).toContain('e.target.value.replace(/\\D/g, "").slice(0, 10)');
  });

  it("does not retry a bad account number", () => {
    expect(ADMIN).toMatch(/enabled: lookupSubmitted\.length === 10,\s*\n\s*retry: false,/);
  });
});

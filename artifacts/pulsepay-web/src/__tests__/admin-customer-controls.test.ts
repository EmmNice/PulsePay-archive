import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), "utf8");
const ADMIN = read("src/pages/Admin.tsx");

const codeOnly = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

const tabBlock = (id: string): string => {
  const start = ADMIN.indexOf(`{tab === "${id}" && (`);
  expect(start, `tab block ${id} not found`).toBeGreaterThan(-1);
  const next = ADMIN.slice(start + 10).search(/\{tab === "[a-z-]+" && \(/);
  return codeOnly(next === -1 ? ADMIN.slice(start) : ADMIN.slice(start, start + 10 + next));
};

const DESTRUCTIVE = [
  "admin-balance-submit",
  "admin-balance-credit",
  "admin-balance-debit",
  "admin-suspend-btn",
  "admin-unsuspend-btn",
  "admin-pnd-apply-btn",
  "admin-pnd-lift-btn",
  "admin-permissions-save",
  "admin-restriction-reason",
  "admin-trigger-pin-reset-btn",
  "admin-unblock-btn",
  "admin-unlock-login-btn",
  "admin-clear-device-btn",
  "admin-freeze-cards-btn",
  "admin-unfreeze-cards-btn",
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
    expect(users).toContain("navigateToUser(u.id)");
  });

  it("still shows the customer's record, read-only", () => {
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
    const definitions = ADMIN.match(/const renderCustomerDetail = /g) ?? [];
    expect(definitions).toHaveLength(1);
    expect(ADMIN).toContain("if (!userDetail) return null;");
  });

  it("gates the actions on withControls", () => {
    expect(ADMIN).toContain("{withControls && (");
  });

  it("keeps the super-admin guards on the actions", () => {
    const fn = ADMIN.slice(
      ADMIN.indexOf("const renderCustomerDetail = "),
      ADMIN.indexOf('{tab === "users" && ('),
    );
    expect(fn).toContain("userDetail.user?.isSuperAdmin !== true");
    expect(fn).not.toContain("SUPER_ADMIN_ID");
  });

  it("keeps the masked-by-default contact reveal", () => {
    expect(ADMIN).toContain("button-reveal-contact");
    expect(ADMIN).toContain("/reveal-contact");
  });

  it("offers a way from the directory to the desk", () => {
    expect(ADMIN).toContain("btn-open-customer-controls");
    expect(ADMIN).toContain('navigateToTab("customer-controls")');
  });
});

describe("the Access Control hydration is still in place", () => {
  it("loads the customer's real permissions before the form can be saved", () => {
    expect(ADMIN).toContain("canBuyAirtime: detailUser.canBuyAirtime !== false");
    expect(ADMIN).toContain("setRestrictionReason(detailUser.restrictionReason ?? \"\")");
  });
});

describe("the lookup resolves before it acts", () => {
  it("only queries on a complete ten-digit number", () => {
    expect(ADMIN).toContain("enabled: lookupSubmitted.length === 10");
  });

  it("clears the open customer before a new lookup", () => {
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

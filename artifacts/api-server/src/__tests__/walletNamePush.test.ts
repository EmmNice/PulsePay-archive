// Pushing the name PulsePay holds onto the wallet.
//
// ## Why this endpoint exists
//
// `wallet-name/refresh` PULLS the name from 9PSB. That is the right tool once 9PSB have processed a
// rename, and useless before then: it faithfully copies "PP / Base Fan" back over itself.
//
// Two situations needed the opposite direction:
//
//   1. REPAIR. A name change approved before the approval path derived the wallet name left the
//      account on the old name, with nothing in the product that would ever bring it forward. The
//      customer's profile read the new name while Add money read the old one.
//
//   2. TESTING BEFORE LAUNCH. In the sandbox 9PSB never actually rename, so the live check can never
//      pass and the end-to-end result can never be observed. This performs the same write an approval
//      performs, so the whole chain can be verified now.
//
// It reads the profile name and writes the wallet name. Never the reverse — so it cannot rename
// anybody, only make the wallet agree with a name that was already approved.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const routes = readFileSync(join(__dirname, "..", "routes", "routes.ts"), "utf8");

const handler = (() => {
  const at = routes.indexOf('"/api/admin/users/:userId/wallet-name/push"');
  expect(at, "the push endpoint should exist").toBeGreaterThan(-1);
  const end = routes.indexOf('"/api/admin/users/:userId/provider-tier/refresh"', at);
  return routes.slice(at, end > at ? end : undefined);
})();

describe("who may call it", () => {
  it("is admin-only and compliance-gated, like the refresh beside it", () => {
    expect(handler).toContain("isAdminMiddleware");
    expect(handler).toContain("isComplianceAdminMiddleware");
  });

  it("is audited, with the before and after name", () => {
    expect(handler).toContain('"WALLET_NAME_PUSH"');
    expect(handler).toMatch(/before,/);
    expect(handler).toMatch(/after: heldName/);
  });
});

describe("what it writes", () => {
  it("derives the name rather than accepting one from the caller", () => {
    // Accepting a name in the body would make this a rename endpoint with no evidence trail.
    expect(handler).toContain("walletAccountName(customer");
    expect(handler).not.toMatch(/req\.body\?\.(name|accountName|heldName)/);
  });

  it("never writes the users table, so it cannot rename anybody", () => {
    expect(handler).not.toMatch(/update\(users\)/);
    expect(handler).not.toMatch(/applyNameChangeNow/);
  });

  it("carries the name to every surface that mirrors it, not just the wallet column", () => {
    expect(handler).toContain("mirrorWalletName(");
    expect(handler).toContain("mirrorQrSettlementName(");
    expect(handler).toContain("mirrorBeneficiaryName(");
  });

  it("scopes the beneficiary rewrite to the wallet's own bank", () => {
    expect(handler).toMatch(/bankCode: stored\.bankCode/);
  });

  it("refuses a customer with no wallet with the current provider", () => {
    expect(handler).toContain("NO_PSB_WALLET");
    expect(handler).toContain("isCurrentProviderAccount(stored)");
  });
});

describe("what it tells the caller", () => {
  it("says plainly that 9PSB still hold their own name", () => {
    // The one thing this cannot change. Without saying so, an admin would read "success" as meaning
    // other banks now return the new name on a name enquiry, which is not true until 9PSB act.
    expect(handler).toMatch(/9PSB still return whatever they hold/);
  });

  it("reports what actually changed rather than a bare success", () => {
    expect(handler).toMatch(/changed: wallet\.columnUpdated \|\| wallet\.blobUpdated/);
    expect(handler).toMatch(/beneficiaryRowsRewritten/);
  });
});

describe("it is distinct from the refresh that pulls from the provider", () => {
  it("does not call the provider at all", () => {
    // The whole point: it must work while 9PSB still hold the old name.
    expect(handler).not.toContain("PaymentService.getVirtualAccount(");
    expect(handler).not.toContain("PROVIDER_UNREACHABLE");
  });

  it("leaves the pull-based refresh in place", () => {
    expect(routes).toContain('"/api/admin/users/:userId/wallet-name/refresh"');
  });
});

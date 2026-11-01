// Pushing the name PulsePay holds onto the wallet. `wallet-name/refresh` pulls the name from 9PSB,
// which only helps once 9PSB have processed a rename. This endpoint goes the other way, to repair a
// wallet left on an old name and to test the chain in the sandbox, where 9PSB never rename.
// It reads the profile name and writes the wallet name, never the reverse, so it cannot rename anyone.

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
    // Other banks still see the old name on a name enquiry until 9PSB act, so the response must say so.
    expect(handler).toMatch(/9PSB still return whatever they hold/);
  });

  it("reports what actually changed rather than a bare success", () => {
    expect(handler).toMatch(/changed: wallet\.columnUpdated \|\| wallet\.blobUpdated/);
    expect(handler).toMatch(/beneficiaryRowsRewritten/);
  });
});

describe("it is distinct from the refresh that pulls from the provider", () => {
  it("does not call the provider at all", () => {
    // It must work while 9PSB still hold the old name.
    expect(handler).not.toContain("PaymentService.getVirtualAccount(");
    expect(handler).not.toContain("PROVIDER_UNREACHABLE");
  });

  it("leaves the pull-based refresh in place", () => {
    expect(routes).toContain('"/api/admin/users/:userId/wallet-name/refresh"');
  });
});

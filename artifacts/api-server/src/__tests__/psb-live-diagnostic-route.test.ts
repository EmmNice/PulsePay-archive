import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const source = fs.readFileSync(path.resolve(__dirname, "../routes/routes.ts"), "utf8");
const start = source.indexOf('app.get("/api/internal/diag/psb-live-contract"');
const end = source.indexOf('app.get(["/api/diag/psb"', start);
const route = source.slice(start, end);

describe("live 9PSB diagnostic route safety contract", () => {
  it("exists, expires, and authorizes before database or provider access", () => {
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const authorization = route.indexOf("livePsbDiagnosticAuthorized");
    expect(authorization).toBeGreaterThan(-1);
    expect(route).toContain("PSB_LIVE_DIAGNOSTIC_EXPIRES_AT");
    expect(authorization).toBeLessThan(route.indexOf("const recent = await db"));
    expect(authorization).toBeLessThan(route.indexOf("psbVas.testConnection"));
  });

  it("contains read-only provider checks and no vend or money movement", () => {
    expect(route).toContain("getCategories");
    expect(route).toContain("getTopupStatus");
    expect(route).toContain("getBillsPaymentStatus");
    for (const forbidden of [
      "purchaseAirtime",
      "purchaseData",
      "initiateBillsPayment",
      "creditWallet",
      "debitWallet",
      ".insert(",
      ".update(",
      ".delete(",
    ]) {
      expect(route, forbidden).not.toContain(forbidden);
    }
  });

  it("returns allowlisted categories rather than raw provider prose", () => {
    expect(route).toContain("providerStatusCategory");
    expect(route).toContain("descriptionCategory");
    expect(route).toContain("errorCategory");
    expect(route).not.toMatch(/providerStatus:\s*row\.providerStatus/);
    expect(route).not.toMatch(/description:\s*scrubProviderMessage/);
    expect(route).not.toMatch(/message:\s*scrubProviderMessage/);
  });
});

import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const source = fs.readFileSync(path.resolve(__dirname, "../routes/routes.ts"), "utf8");
const start = source.indexOf('app.get("/api/internal/diag/psb-live-contract"');
const end = source.indexOf('app.post("/api/internal/diag/psb-live-probe"', start);
const route = source.slice(start, end);
const probeStart = end;
const probeEnd = source.indexOf('app.get(["/api/diag/psb"', probeStart);
const probeRoute = source.slice(probeStart, probeEnd);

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


describe("one-time monetary 9PSB probe safety contract", () => {
  it("requires an explicit enable flag, expiring token, fixed legacy reference, and refunded source", () => {
    expect(probeStart).toBeGreaterThan(-1);
    expect(probeEnd).toBeGreaterThan(probeStart);
    expect(probeRoute).toContain('PSB_LIVE_PROBE_ENABLED !== "true"');
    expect(probeRoute).toContain("livePsbDiagnosticAuthorized");
    expect(probeRoute).toContain("!psbVas.vasSandboxMode()");
    expect(probeRoute).toContain("PSB_LIVE_PROBE_SOURCE_TX");
    expect(probeRoute).toContain("PSB_LIVE_PROBE_REFERENCE");
    expect(probeRoute).toContain("/^9PA\\d{15}$/");
    expect(probeRoute).toContain("amount !== 100");
    expect(probeRoute).toContain('source.status !== "refunded"');
    expect(probeRoute).toContain('`REFUND-${sourceTransactionId}`');
  });

  it("atomically claims the fixed reference before the only vend and always supports status recovery", () => {
    const claimAt = probeRoute.indexOf(".onConflictDoNothing");
    const vendAt = probeRoute.indexOf("psbVas.purchaseAirtime");
    expect(claimAt).toBeGreaterThan(-1);
    expect(vendAt).toBeGreaterThan(claimAt);
    expect(probeRoute).toContain('provider: "psb-live-probe"');
    expect(probeRoute).toContain("eventRef: reference");
    expect(probeRoute).toContain('mode = claim ? "vend-once"');
    expect(probeRoute).toContain('vend = { ok: null, status: "NOT_REPEATED" }');
    expect(probeRoute).toContain("getTopupStatus(reference)");
    expect(probeRoute.match(/purchaseAirtime/g)).toHaveLength(1);
    expect(probeRoute).toContain("vendSucceeded || statusSucceeded");
    expect(probeRoute).toContain("vendDefinitivelyFailed || statusFailed");
  });

  it("never changes a customer transaction or wallet", () => {
    for (const forbidden of [
      "creditWallet",
      "debitWallet",
      "refundOnce",
      "purchaseData",
      "initiateBillsPayment",
      "insert(transactions)",
      "update(transactions)",
      "insert(wallets)",
      "update(wallets)",
    ]) {
      expect(probeRoute, forbidden).not.toContain(forbidden);
    }
  });
});

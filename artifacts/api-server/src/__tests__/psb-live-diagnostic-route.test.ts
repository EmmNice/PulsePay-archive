import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const source = fs.readFileSync(path.resolve(__dirname, "../routes/routes.ts"), "utf8");
const start = source.indexOf('app.get("/api/internal/diag/psb-live-contract"');
const end = source.indexOf('app.post("/api/internal/diag/psb-live-probe"', start);
const route = source.slice(start, end);
const probeStart = end;
const probeEnd = source.indexOf('app.post("/api/internal/diag/vtpass-live-probe/:kind"', probeStart);
const probeRoute = source.slice(probeStart, probeEnd);
const vtpassProbeStart = probeEnd;
const vtpassProbeEnd = source.indexOf('app.get(["/api/diag/psb"', vtpassProbeStart);
const vtpassProbeRoute = source.slice(vtpassProbeStart, vtpassProbeEnd);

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
    expect(probeRoute).toContain("PSB_LIVE_PROBE_USE_HISTORICAL_FIXTURE");
    expect(probeRoute).toContain('"09124455555"');
    expect(probeRoute).toContain('"AIRTEL"');
    expect(probeRoute).toContain("PSB_LIVE_PROBE_REFERENCES");
    expect(probeRoute).toContain("/^9PA\\d{15}$/");
    expect(probeRoute).toContain("/^VAS29PSBA\\d{9,16}$/");
    expect(probeRoute).toContain("/^\\d{18,25}$/");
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


describe("one-time VTpass bill-contract probes", () => {
  it("requires sandbox, explicit enablement, and expiring authorization", () => {
    expect(vtpassProbeStart).toBeGreaterThan(-1);
    expect(vtpassProbeEnd).toBeGreaterThan(vtpassProbeStart);
    expect(vtpassProbeRoute).toContain('VTPASS_LIVE_PROBE_ENABLED !== "true"');
    expect(vtpassProbeRoute).toContain("livePsbDiagnosticAuthorized");
    expect(vtpassProbeRoute).toContain('vtpassProbeHost !== "sandbox.vtpass.com"');
    expect(vtpassProbeRoute).toContain('vtpassProbeProtocol !== "https:"');
  });

  it("covers current real catalogues and verified sandbox fixtures for every bill kind", () => {
    for (const kind of ["airtime", "data", "electricity"]) {
      expect(vtpassProbeRoute).toContain(`kind === "${kind}"`);
    }
    expect(vtpassProbeRoute).toContain('["airtime", "data", "electricity", "cable"]');
    expect(vtpassProbeRoute).toContain('serviceVariations("mtn-data")');
    expect(vtpassProbeRoute).toContain('serviceVariations("dstv")');
    expect(vtpassProbeRoute).toContain('billersCode: "1111111111111"');
    expect(vtpassProbeRoute).toContain('billersCode: "1212121212"');
    expect(vtpassProbeRoute).toContain("item.fixedPrice");
    expect(vtpassProbeRoute).toContain("expectedCost");
  });

  it("atomically claims each kind before one pay and makes repeats status-only", () => {
    const claimAt = vtpassProbeRoute.indexOf(".onConflictDoNothing");
    const payAt = vtpassProbeRoute.indexOf("vtpassApi.pay(input)");
    expect(claimAt).toBeGreaterThan(-1);
    expect(payAt).toBeGreaterThan(claimAt);
    expect(vtpassProbeRoute).toContain('provider: "vtpass-live-probe"');
    expect(vtpassProbeRoute).toContain('mode = claim ? "vend-once"');
    expect(vtpassProbeRoute).toContain("vtpassApi.requery(existing.requestId)");
    expect(vtpassProbeRoute).toContain("if (claim || definitive)");
    expect(vtpassProbeRoute).toContain('definitive === "NO_ATTEMPT"');
    expect(vtpassProbeRoute).toContain("providerCost: reply.cost");
    expect(vtpassProbeRoute.match(/vtpassApi\.pay\(input\)/g)).toHaveLength(1);
  });

  it("never changes a customer transaction or wallet", () => {
    for (const forbidden of [
      "creditWallet",
      "debitWallet",
      "refundOnce",
      "insert(transactions)",
      "update(transactions)",
      "insert(wallets)",
      "update(wallets)",
    ]) {
      expect(vtpassProbeRoute, forbidden).not.toContain(forbidden);
    }
  });
});

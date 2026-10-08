import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const source = fs.readFileSync(path.resolve(__dirname, "../routes/routes.ts"), "utf8");
const certificationStart = source.indexOf('app.post("/api/internal/diag/bill-e2e-account"');
const certificationEnd = source.indexOf('app.get("/api/internal/diag/psb-live-contract"', certificationStart);
const certificationRoutes = source.slice(certificationStart, certificationEnd);
const start = source.indexOf('app.get("/api/internal/diag/psb-live-contract"');
const end = source.indexOf('app.post("/api/internal/diag/psb-live-probe"', start);
const route = source.slice(start, end);
const probeStart = end;
const probeEnd = source.indexOf('app.post("/api/internal/diag/psb-live-data-probe"', probeStart);
const probeRoute = source.slice(probeStart, probeEnd);
const dataProbeStart = probeEnd;
const dataProbeEnd = source.indexOf('app.post("/api/internal/diag/psb-live-electricity-probe"', dataProbeStart);
const dataProbeRoute = source.slice(dataProbeStart, dataProbeEnd);
const electricityProbeStart = dataProbeEnd;
const electricityProbeEnd = source.indexOf('app.post("/api/internal/diag/vtpass-live-probe/:kind"', electricityProbeStart);
const electricityProbeRoute = source.slice(electricityProbeStart, electricityProbeEnd);
const vtpassProbeStart = electricityProbeEnd;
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
    expect(probeRoute).toContain("PSB_LIVE_PROBE_USE_DOCUMENTED_FIXTURE");
    expect(probeRoute).toContain('"09124455555"');
    expect(probeRoute).toContain('"08012345678"');
    expect(probeRoute).toContain('"AIRTEL"');
    expect(probeRoute).toContain('"MTN"');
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


describe("exact provider-documented 9PSB data flow", () => {
  it("fetches a current ₦500 plan before sending the documented payload fields", () => {
    expect(dataProbeStart).toBeGreaterThan(-1);
    expect(dataProbeEnd).toBeGreaterThan(dataProbeStart);
    expect(dataProbeRoute).toContain('PSB_LIVE_DATA_PROBE_ENABLED !== "true"');
    expect(dataProbeRoute).toContain("!psbVas.vasSandboxMode()");
    expect(dataProbeRoute).toContain('const phone = "08012345678"');
    expect(dataProbeRoute).toContain("const amount = 500");
    expect(dataProbeRoute).toContain("psbVas.getDataPlans(phone)");
    expect(dataProbeRoute).toContain("psbVas.purchaseData");
    expect(dataProbeRoute).toContain('network: "MTN"');
    expect(dataProbeRoute).toContain("productId: existing.productId");
    expect(dataProbeRoute).toContain("transactionReference: reference");
  });

  it("claims the exact reference before one data vend and makes repeats status-only", () => {
    const claimAt = dataProbeRoute.indexOf(".onConflictDoNothing");
    const vendAt = dataProbeRoute.indexOf("psbVas.purchaseData");
    expect(claimAt).toBeGreaterThan(-1);
    expect(vendAt).toBeGreaterThan(claimAt);
    expect(dataProbeRoute).toContain('provider: "psb-live-data-probe"');
    expect(dataProbeRoute).toContain('mode = claim ? "vend-once"');
    expect(dataProbeRoute).toContain("getTopupStatus(reference)");
    expect(dataProbeRoute.match(/purchaseData/g)).toHaveLength(1);
  });

  it("does not touch a customer transaction or wallet", () => {
    for (const forbidden of [
      "creditWallet",
      "debitWallet",
      "refundOnce",
      "purchaseAirtime",
      "initiateBillsPayment",
      "insert(transactions)",
      "update(transactions)",
      "insert(wallets)",
      "update(wallets)",
    ]) {
      expect(dataProbeRoute, forbidden).not.toContain(forbidden);
    }
  });
});


describe("exact provider-documented 9PSB electricity flow", () => {
  it("validates the committed fixture and forwards every required pay field", () => {
    expect(electricityProbeStart).toBeGreaterThan(-1);
    expect(electricityProbeEnd).toBeGreaterThan(electricityProbeStart);
    expect(electricityProbeRoute).toContain('PSB_LIVE_BILL_PROBE_ENABLED !== "true"');
    expect(electricityProbeRoute).toContain("!psbVas.vasSandboxMode()");
    expect(electricityProbeRoute).toContain('const billerId = "CW-01"');
    expect(electricityProbeRoute).toContain('const customerId = "12345678910"');
    expect(electricityProbeRoute).toContain('const itemId = "E01E"');
    expect(electricityProbeRoute).toContain('const customerPhone = "08012345678"');
    expect(electricityProbeRoute).toContain("validateBillerInputs");
    expect(electricityProbeRoute).toContain("initiateBillsPayment");
    expect(electricityProbeRoute).toContain("customerName: validation.customerName");
    expect(electricityProbeRoute).toContain("otherField: validation.otherField");
  });

  it("claims before the only payment and requeries the same reference", () => {
    const claimAt = electricityProbeRoute.indexOf(".onConflictDoNothing");
    const vendAt = electricityProbeRoute.indexOf("psbVas.initiateBillsPayment");
    expect(claimAt).toBeGreaterThan(-1);
    expect(vendAt).toBeGreaterThan(claimAt);
    expect(electricityProbeRoute).toContain('provider: "psb-live-electricity-probe"');
    expect(electricityProbeRoute).toContain('mode = claim ? "vend-once"');
    expect(electricityProbeRoute).toContain("getBillsPaymentStatus(reference)");
    expect(electricityProbeRoute.match(/initiateBillsPayment/g)).toHaveLength(1);
  });

  it("does not expose returned customer identity or token values", () => {
    expect(electricityProbeRoute).toContain("validation: { ok: true }");
    expect(electricityProbeRoute).toContain("tokenPresent: !!result.token");
    expect(electricityProbeRoute).not.toMatch(/return res\.json\([\s\S]*customerName/);
    expect(electricityProbeRoute).not.toMatch(/return res\.json\([\s\S]*customerPhone/);
  });
});


describe("funded end-to-end bill certification account", () => {
  it("is short-lived, token-gated, test-provider-only and marked as a test actor", () => {
    expect(certificationStart).toBeGreaterThan(-1);
    expect(certificationEnd).toBeGreaterThan(certificationStart);
    expect(certificationRoutes).toContain('BILL_E2E_CERT_ENABLED !== "true"');
    expect(certificationRoutes).toContain("livePsbDiagnosticAuthorized");
    expect(certificationRoutes).toContain("!psbVas.vasSandboxMode()");
    expect(certificationRoutes).toContain("flutterwave.flutterwaveIsLive");
    expect(certificationRoutes).toContain("!psbVas.psbVasEnabled");
    expect(certificationRoutes).toContain("!flutterwave.flutterwaveEnabled");
    expect(certificationRoutes).toContain('certificationChain.join(",") !== "psb,flutterwave"');
    expect(certificationRoutes).toContain("isTestActor: true");
    expect(certificationRoutes).toContain("CERTIFICATION_RUN_ID_ALREADY_USED");
    expect(certificationRoutes).toContain('provider: "synthetic"');
  });

  it("cannot fund, transfer, or use general wallet products outside the four bill permissions", () => {
    expect(certificationRoutes).toContain("canFundWallet: false");
    expect(certificationRoutes).toContain("canUseWallet: false");
    expect(certificationRoutes).toContain("canBuyAirtime: true");
    expect(certificationRoutes).toContain("canBuyData: true");
    expect(certificationRoutes).toContain("canPayElectricity: true");
    expect(certificationRoutes).toContain("canPayCableTV: true");
  });

  it("funds exactly once through an audited ledger credit and returns a normal session", () => {
    const claimAt = certificationRoutes.indexOf('provider: "bill-e2e-certification"');
    const creditAt = certificationRoutes.indexOf("storage.creditWallet");
    expect(claimAt).toBeGreaterThan(-1);
    expect(creditAt).toBeGreaterThan(claimAt);
    expect(certificationRoutes).toContain("50_000");
    expect(certificationRoutes).toContain('"test_certification_funding"');
    expect(certificationRoutes).toContain("await db.transaction(async (tx)");
    expect(certificationRoutes).toContain("{ gatewayReference: fundingReference, tx }");
    expect(certificationRoutes).toContain("req.session.regenerate");
    expect(certificationRoutes).toContain("req.session.userId = userId");
  });

  it("can reissue only the same active isolated account session within the certification window", () => {
    expect(certificationRoutes).toContain('app.post("/api/internal/diag/bill-e2e-account/session"');
    expect(certificationRoutes).toContain("CERTIFICATION_ACCOUNT_NOT_RESUMABLE");
    expect(certificationRoutes).toContain("account.isSuspended");
    expect(certificationRoutes).toContain("req.session.regenerate");
  });

  it("cleanup refuses active work, suspends all sessions, and quarantines residual evidence", () => {
    expect(certificationRoutes).toContain('inArray(transactions.status, ["processing", "pending"])');
    expect(certificationRoutes).toContain("state IN ('in_progress', 'indeterminate')");
    expect(certificationRoutes).toContain("revokeSessionsForSecurityAction");
    expect(certificationRoutes).not.toContain('"test_certification_cleanup"');
    expect(certificationRoutes).toContain("quarantinedBalance");
    expect(certificationRoutes).toContain("isSuspended: true");
    expect(certificationRoutes).toContain("isActive: false");
    expect(certificationRoutes).toContain("req.session.destroy");
  });
});

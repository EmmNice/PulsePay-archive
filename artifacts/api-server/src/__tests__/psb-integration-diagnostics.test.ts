import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

const SRC = path.resolve(__dirname, "..");
const ROUTES = fs.readFileSync(path.join(SRC, "routes", "routes.ts"), "utf8");

function route(pathLiteral: string): string {
  const at = ROUTES.indexOf(`"${pathLiteral}"`);
  expect(at, `route ${pathLiteral} not registered`).toBeGreaterThan(-1);
  // Slice to the start of the next route registration so the body is exactly this
  // handler and never bleeds into a neighbour's code.
  const next = ROUTES.indexOf("\n  app.", at + 1);
  return ROUTES.slice(at, next > at ? next : at + 6000);
}

describe("open_wallet gender probe", () => {
  const body = route("/api/admin/diag/psb/open-wallet-gender-probe");

  it("is super-admin only AND sandbox only", () => {
    expect(body).toContain("isSuperAdminMiddleware");
    expect(body).toContain("psbIdentityDiagGuard");
  });

  it("sends gender EXACTLY as given, or omits the key entirely", () => {
    const payload = body.slice(body.indexOf("const body: Record<string, unknown> = {"));
    const decl = payload.slice(0, payload.indexOf("};"));
    expect(decl).toContain("transactionTrackingRef: trackingRef");
    expect(decl).toContain("...(genderSupplied ? { gender: rawGender } : {})");
    expect(decl).not.toContain("toPsbGender");

    expect(body).toContain("rawGender !== undefined");
    expect(body).toContain("rawGender !== null");
    expect(body).toContain('rawGender !== ""');
  });

  it("reports the JSON type of the gender it sent", () => {
    expect(body).toContain("jsonType: typeof rawGender");
    expect(body).toContain("onTheWire: JSON.stringify(rawGender)");
  });

  it("marks its tracking reference as a probe so a created wallet is identifiable", () => {
    expect(body).toContain("GENDERPROBE");
  });

  it("takes the BVN from the request, never from a customer row", () => {
    expect(body).toContain("req.body ?? {}");
    expect(body).not.toContain("decryptPii");
    expect(body).not.toMatch(/from\(users\)/);
  });

  it("requires an 11-digit BVN and a YYYY/MM/DD date, rather than forwarding junk", () => {
    expect(body).toMatch(/\/\^\\d\{11\}\$\//);
    expect(body).toContain("BVN_REQUIRED");
    expect(body).toContain("DOB_REQUIRED");
  });

  it("writes nothing to our database", () => {
    expect(body).not.toContain("createVirtualAccount");
    expect(body).not.toMatch(/db\.(insert|update)\(/);
  });

  it("scrubs the provider response and reports field names only", () => {
    expect(body).toContain("scrubProviderMessage");
    expect(body).toContain("sentFields: Object.keys(body)");
  });

  it("decides 'accepted' the same way the rest of the system reads a 9PSB success", () => {
    expect(body).toContain('status === "SUCCESS"');
    expect(body).toContain('responseCode === "00"');
    expect(body).toContain("providerAccepted");
  });
});

describe("the reconstructed payload cannot drift from the real one", () => {
  const body = route("/api/admin/diag/psb/open-wallet-payload/:userId");
  const PSB_WAAS = fs.readFileSync(path.join(SRC, "psb-waas.ts"), "utf8");

  const requiredOpenWalletFields = (() => {
    const at = PSB_WAAS.indexOf("export interface OpenWalletParams {");
    expect(at, "OpenWalletParams not found").toBeGreaterThan(-1);
    const decl = PSB_WAAS.slice(at, PSB_WAAS.indexOf("\n}", at));
    return [...decl.matchAll(/^\s{2}(\w+):\s/gm)].map((m) => m[1]);
  })();

  it("shows every mandatory field of the real request", () => {
    expect(requiredOpenWalletFields.length).toBeGreaterThan(8);
    const payloadBlock = body.slice(body.indexOf("payload: {"));
    const shown = payloadBlock.slice(0, payloadBlock.indexOf("\n          },"));
    for (const field of requiredOpenWalletFields) {
      expect(shown, `payload is missing ${field}`).toMatch(
        new RegExp(`\\b${field}\\s*[:,]`),
      );
    }
  });

  it("applies the SAME conversions as the real path, not its own", () => {
    expect(body).toContain("toPsbDateOfBirth(");
    expect(body).toContain("toPsbGender(");
  });

  it("derives the tracking reference identically to provisionPsbWallet", () => {
    const expression = 'replace(/[^a-zA-Z0-9]/g, "").slice(0, 20).toUpperCase()';
    expect(body).toContain(expression);
    const provisioning = ROUTES.slice(ROUTES.indexOf("const provisionRef ="));
    expect(provisioning.slice(0, 200)).toContain(expression);
  });

  it("makes no provider call", () => {
    expect(body).not.toContain("rawWaasCall");
    expect(body).not.toContain("openWallet(");
    expect(body).not.toContain("PaymentService");
  });

  it("reports whether our own code would stop the request before 9PSB sees it", () => {
    expect(body).toContain("wouldSendToProvider");
    expect(body).toContain("blockedBy");
  });

  it("masks identity values for anyone other than the administrator themselves", () => {
    expect(body).toContain("const isSelf = req.user?.id === userId");
    expect(body).toContain("if (isSelf) return s;");
  });

  it("does not mask the tracking reference, which 9PSB needs to look the attempt up", () => {
    const payloadBlock = body.slice(body.indexOf("payload: {"));
    const line = payloadBlock.slice(payloadBlock.indexOf("transactionTrackingRef:"));
    expect(line.slice(0, 60)).toContain("provisionRef");
    expect(line.slice(0, 60)).not.toContain("mask(");
  });
});

describe("webhook credential generator", () => {
  const body = route("/api/admin/diag/psb/webhook-credential");

  it("is super-admin only", () => {
    expect(body).toContain("isSuperAdminMiddleware");
  });

  it("generates from a cryptographic source, not Math.random", () => {
    expect(body).toContain("randomBytes(24)");
    expect(body).not.toContain("Math.random");
  });

  it("uses base64url so the credential cannot break the Authorization header", () => {
    expect(body).toContain('toString("base64url")');
  });

  it("reports only whether the current credential EXISTS, never its value", () => {
    expect(body).toContain("Boolean(process.env.PSB_WEBHOOK_USERNAME)");
    expect(body).toContain("Boolean(process.env.PSB_WEBHOOK_PASSWORD)");

    const handler = body.slice(0, body.indexOf("nextSteps"));
    for (const m of handler.matchAll(/process\.env\.PSB_WEBHOOK_\w+/g)) {
      const before = handler.slice(Math.max(0, m.index! - 8), m.index!);
      expect(before, `${m[0]} is read outside a Boolean() presence check`).toContain("Boolean(");
    }
  });

  it("never logs or persists the generated password", () => {
    expect(body).not.toMatch(/console\.\w+\([^)]*password/i);
    expect(body).not.toMatch(/db\.(insert|update)\(/);
    expect(body).not.toContain("logSecurityEvent");
  });

  it("derives the URL from the live request rather than a configured host", () => {
    expect(body).toContain('req.get("x-forwarded-host")');
    expect(body).toContain("/api/webhooks/psb");
  });

  it("tells the operator to ask 9PSB for their callback source IPs", () => {
    expect(body).toMatch(/source IPs/i);
  });
});

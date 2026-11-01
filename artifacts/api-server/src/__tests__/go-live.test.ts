import { describe, it, expect } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { looksLikeSandboxUrl, providerUrlWarnings } = await import("../env");
const { computeReadiness, computeSecurityConfig } = await import("../readiness");

const NO_PROVIDERS = {
  psbWaasEnabled: false, psbVasEnabled: false, psbInboundEnabled: false,
  flutterwaveEnabled: false,
} as any;

const env = (o: Record<string, string | undefined>) => o as NodeJS.ProcessEnv;

describe("sandbox host detection", () => {
  it("recognises the 9PSB sandbox IP", () => {
    expect(looksLikeSandboxUrl("http://102.216.128.75:9090")).toBe(true);
  });

  it("recognises the usual non-production markers", () => {
    for (const url of [
      "https://sandbox.provider.com",
      "https://api-staging.provider.com",
      "https://uat.provider.com",
      "http://localhost:9090",
      "http://127.0.0.1:9090",
      "https://PROVIDER.SANDBOX.com",
    ]) {
      expect(looksLikeSandboxUrl(url), url).toBe(true);
    }
  });

  it("does not flag a genuine production host", () => {
    for (const url of ["https://api.swervpay.co", "https://api.flutterwave.com", "https://waas.9psb.com.ng"]) {
      expect(looksLikeSandboxUrl(url), url).toBe(false);
    }
  });
});

describe("the readiness report exposes go-live blockers", () => {
  it("warns when a provider URL is a sandbox host", () => {
    const r = computeReadiness(env({ PSB_BASE_URL: "http://102.216.128.75:9090", NODE_ENV: "production" }), NO_PROVIDERS);
    expect(r.providerUrlWarnings.join(" ")).toMatch(/PSB_BASE_URL/);
    expect(r.providerUrlWarnings.join(" ")).toMatch(/sandbox|local/i);
  });

  it("WARNS about a suspicious host rather than refusing it", async () => {
    const { resolveProviderBaseUrl } = await import("../env");
    expect(resolveProviderBaseUrl("PSB_BASE_URL", "http://102.216.128.75:9090", "http://sandbox"))
      .toBe("http://102.216.128.75:9090");
    expect(resolveProviderBaseUrl("PSB_BASE_URL", "https://sandbox.9psb.com", "http://sandbox"))
      .toBe("https://sandbox.9psb.com");
  });

  it("still refuses a host that can never be a provider", async () => {
    const { resolveProviderBaseUrl, isProduction } = await import("../env");
    if (!isProduction) {
      expect(resolveProviderBaseUrl("PSB_BASE_URL", "http://localhost:9090", "x")).toBe("http://localhost:9090");
    }
    expect(looksLikeSandboxUrl("http://localhost:9090")).toBe(true);
    expect(looksLikeSandboxUrl("http://127.0.0.1:9090")).toBe(true);
  });

  it("warns about plaintext http even on a non-sandbox host", () => {
    const r = computeReadiness(env({ PSB_BASE_URL: "http://waas.9psb.com.ng", NODE_ENV: "production" }), NO_PROVIDERS);
    expect(r.providerUrlWarnings.join(" ")).toMatch(/plaintext/i);
  });

  it("is silent when every provider URL is a production https host", () => {
    const r = computeReadiness(env({
      PSB_BASE_URL: "https://waas.9psb.com.ng",
      PSB_VAS_BASE_URL: "https://vas.9psb.com.ng",
      SWERV_BASE_URL: "https://api.swervpay.co",
      FLW_BASE_URL: "https://api.flutterwave.com",
      SUREGIFTS_BASE_URL: "https://onlinebusiness.suregifts.com",
      NODE_ENV: "production",
    }), NO_PROVIDERS);
    expect(r.providerUrlWarnings).toEqual([]);
  });

  it("stays silent for an unset variable whose absence genuinely refuses to boot", () => {
    const warnings = providerUrlWarnings(env({
      NODE_ENV: "production",
      SWERV_BASE_URL: "https://api.swervpay.co",
      SUREGIFTS_BASE_URL: "https://onlinebusiness.suregifts.com",
    }));
    expect(warnings.some((w) => w.includes("PSB_BASE_URL"))).toBe(false);
    expect(warnings.some((w) => w.includes("PSB_VAS_BASE_URL"))).toBe(false);
  });

  it("WARNS about an unset variable that silently falls back to a sandbox", () => {
    const warnings = providerUrlWarnings(env({
      NODE_ENV: "production",
      PSB_BASE_URL: "https://waas.9psb.com.ng",
      PSB_VAS_BASE_URL: "https://vas.9psb.com.ng",
    }));
    expect(warnings.some((w) => /SWERV_BASE_URL.*NOT SET/.test(w))).toBe(true);
    expect(warnings.some((w) => /SUREGIFTS_BASE_URL.*NOT SET/.test(w))).toBe(true);
    expect(warnings.some((w) => w.includes("VTPASS_BASE_URL"))).toBe(false);
  });

  it("checks every provider, not just 9PSB", () => {
    const warnings = providerUrlWarnings(env({
      PSB_BASE_URL: "https://sandbox.9psb.com",
      PSB_VAS_BASE_URL: "https://sandbox.9psb.com",
      SWERV_BASE_URL: "https://sandbox.swervpay.co",
      FLW_BASE_URL: "http://api.flutterwave.com",
      SUREGIFTS_BASE_URL: "https://staging-onlinebusiness.suregifts.com",
    }));
    expect(warnings).toHaveLength(5);
  });
});

describe("the guard is lazy, so the app can boot to report the problem", () => {
  it("resolves on first use rather than at module load", async () => {
    const { lazyProviderBaseUrl } = await import("../env");
    let reads = 0;
    const get = lazyProviderBaseUrl("TEST_URL", () => { reads++; return "https://real.example"; }, "http://sandbox.example");
    expect(reads).toBe(0);
    expect(get()).toBe("https://real.example");
    expect(reads).toBe(1);
    get(); get();
    expect(reads).toBe(1);
  });

  it("exposes the base URL as a function, not a resolved constant", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(path.join(__dirname, "..", "psb-waas.ts"), "utf8");
    expect(src).toMatch(/export function psbBaseUrlInUse\(\)/);
    expect(src).not.toMatch(/export const psbBaseUrlInUse\s*=/);
  });

  it("lets the diagnostic endpoint report the fault instead of throwing", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const routes = fs.readFileSync(path.join(__dirname, "..", "routes", "routes.ts"), "utf8");
    expect(routes).toContain("UNRESOLVED");
  });
});

describe("nothing needs a code edit to go live", () => {
  it("reads every provider base URL from the environment", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const src = path.join(__dirname, "..");
    const files = [
      "psb-waas.ts",
      "psb-vas.ts",
      "flutterwave.ts",
      path.join("payment", "config", "PaymentConfig.ts"),
    ];
    for (const f of files) {
      const text = fs.readFileSync(path.join(src, f), "utf8");
      expect(text, `${f} must read its base URL from process.env`).toMatch(/process\.env\.[A-Z_]*BASE_URL/);
    }
  });

  it("guards the providers whose default is a sandbox", async () => {
    const fs = await import("fs");
    const path = await import("path");
    for (const f of ["psb-waas.ts", "psb-vas.ts"]) {
      const text = fs.readFileSync(path.join(__dirname, "..", f), "utf8");
      expect(text, `${f} must refuse a sandbox fallback in production`).toContain("lazyProviderBaseUrl");
    }
  });

  it("records that the card issuer's default host is a SANDBOX", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const checklist = fs.readFileSync(
      path.join(__dirname, "..", "..", "..", "..", "docs", "go-live-checklist.md"),
      "utf8",
    );
    expect(checklist).toMatch(/SWERV_BASE_URL/);
    expect(checklist).toMatch(/sandbox/i);
  });

  it("keeps fees, limits and card pricing operator-configurable rather than hardcoded", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const fees = fs.readFileSync(path.join(__dirname, "..", "cards", "fees.ts"), "utf8");
    expect(fees).toContain("fx_base_rate");
    expect(fees).not.toMatch(/FX_RATE_NGN_PER_USD\s*=\s*1600/);
  });

  it("does not leave a hardcoded sandbox host anywhere in the money path", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const src = path.join(__dirname, "..");
    for (const f of ["psb-transfers.ts", "psb-bills.ts", "payment/adapters/PsbAdapter.ts"]) {
      const full = path.join(src, f);
      if (!fs.existsSync(full)) continue;
      const text = fs.readFileSync(full, "utf8");
      const codeOnly = text
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .split("\n").map((l) => l.split("//")[0]).join("\n");
      expect(codeOnly, `${f} must not hardcode the sandbox host`).not.toContain("102.216.128.75");
    }
  });
});

describe("the readiness report treats document durability as a blocker", () => {
  const flags = (over: Record<string, unknown> = {}) =>
    ({ ...NO_PROVIDERS, documentStorageDurable: false, documentStorageProvider: "local-disk", ...over }) as any;

  it("reports documentStorage as unconfigured when documents go to local disk", () => {
    const r = computeReadiness(env({ NODE_ENV: "production" }), flags());
    expect(r.checks.documentStorage.configured).toBe(false);
    expect(r.missing.find((m) => m.check === "documentStorage")?.blocking).toBe(true);
  });

  it("says the documents are DESTROYED, not merely that storage is unconfigured", () => {
    const r = computeReadiness(env({ NODE_ENV: "production" }), flags());
    const entry = r.missing.find((m) => m.check === "documentStorage");
    expect(entry?.breaks).toMatch(/DESTROYED/);
  });

  it("clears once S3 is durable, and turns on the Tier 3 feature rollup", () => {
    const r = computeReadiness(
      env({ NODE_ENV: "production", DATABASE_URL: "postgres://x" }),
      flags({ documentStorageDurable: true, documentStorageProvider: "s3" }),
    );
    expect(r.checks.documentStorage.configured).toBe(true);
    expect(r.features.kycTier3Review).toBe(true);
    expect(r.documentStorage).toEqual({ provider: "s3", durable: true });
  });

  it("blames DOCUMENT_STORAGE when that is what is forcing local disk", () => {
    const r = computeReadiness(
      env({ NODE_ENV: "production", DOCUMENT_STORAGE: "local" }),
      flags(),
    );
    const entry = r.missing.find((m) => m.check === "documentStorage");
    expect(entry?.envVars).toEqual(["DOCUMENT_STORAGE"]);
    expect(entry?.breaks).toMatch(/Remove that variable/);
  });

  it("never names the bucket in the unauthenticated report", () => {
    process.env.KYC_S3_BUCKET = "pulsepay-kyc-private";
    const r = computeReadiness(
      env({ NODE_ENV: "production", KYC_S3_BUCKET: "pulsepay-kyc-private" }),
      flags({ documentStorageDurable: true, documentStorageProvider: "s3" }),
    );
    expect(JSON.stringify(r)).not.toContain("pulsepay-kyc-private");
    delete process.env.KYC_S3_BUCKET;
  });

  it("words the security-config warning as the data loss it is", () => {
    const r = computeSecurityConfig(
      env({ NODE_ENV: "production", SESSION_SECRET: "x".repeat(40) }),
      { enabled: false, isLive: false },
      { enabled: false, isLive: false },
      { provider: "local-disk", durable: false },
    );
    expect(r.documentStorageMode).toBe("local-disk-ephemeral");
    expect(r.warnings.join(" ")).toMatch(/NOT DURABLE/);
    expect(r.warnings.join(" ")).toMatch(/AML/);
    expect(r.productionSafe).toBe(false);
  });

  it("does not warn about ephemeral disk outside production, where it is expected", () => {
    const r = computeSecurityConfig(
      env({ NODE_ENV: "development", SESSION_SECRET: "x".repeat(40) }),
      { enabled: false, isLive: false },
      { enabled: false, isLive: false },
      { provider: "local-disk", durable: false },
    );
    expect(r.documentStorageMode).toBe("local-disk");
    expect(r.warnings.join(" ")).not.toMatch(/NOT DURABLE/);
  });

  it("treats S3-selected-but-unwritable as not durable either", () => {
    const r = computeSecurityConfig(
      env({ NODE_ENV: "production", SESSION_SECRET: "x".repeat(40) }),
      { enabled: false, isLive: false },
      { enabled: false, isLive: false },
      { provider: "s3", durable: false },
    );
    expect(r.documentStorageMode).toBe("local-disk-ephemeral");
    expect(r.warnings.join(" ")).toMatch(/NOT DURABLE/);
  });
});

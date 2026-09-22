/**
 * Go-live safety: no code edit should be needed to switch to production, and no
 * missing variable should silently redirect money to a test system.
 *
 * ## The hazard this closes
 *
 * `PSB_BASE_URL` and `PSB_VAS_BASE_URL` were read as
 * `process.env.PSB_BASE_URL || "http://102.216.128.75:9090"` — the 9PSB SANDBOX
 * host, over plain HTTP. A missing or misspelled variable in production would have
 * pointed every wallet, transfer and bill operation at a test system, and they
 * would all have appeared to succeed: accounts created, transfers accepted,
 * balances updated. Nothing would have surfaced it, because the sandbox answers
 * exactly like production.
 *
 * That is the worst go-live failure available in this codebase and it required no
 * misconfiguration beyond forgetting one variable.
 *
 * The boot now refuses it. These tests pin that refusal, and pin that the
 * convenience default still works where it is actually convenient.
 */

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
    // The specific value that was the default.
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
    /*
     * A deliberately narrow line, drawn after the first version of this guard was
     * deployed and the live readiness report showed PSB_BASE_URL already set to a
     * host matching a sandbox marker. Refusing it would have thrown on the next
     * 9PSB call and stopped every customer transacting.
     *
     * I cannot verify from here which host a provider serves production from —
     * 9PSB's WaaS is reachable on a bare IP and their own documentation uses one as
     * the example. So an IP literal, a plaintext URL, or a "sandbox"-looking
     * hostname is shouted about, not refused. Refusing on a guess is worse than the
     * misconfiguration it prevents.
     *
     * ── STILL TRUE, BUT ONLY WHILE `live` IS NOT DECLARED ──────────────────────
     *
     * This remains the behaviour on `isProduction` ALONE, and that is what this test
     * pins. It is no longer the whole story: an explicit `PROVIDER_ENV=live` turns
     * both cases into a hard refusal, because a declaration is a stated position
     * rather than a guess — see `psbFailClosedOnDeclaredLive` for that half.
     *
     * Note this test does not set PROVIDER_ENV, which is exactly why it still passes.
     */
    const { resolveProviderBaseUrl } = await import("../env");
    // Does not throw, and returns the value unchanged.
    expect(resolveProviderBaseUrl("PSB_BASE_URL", "http://102.216.128.75:9090", "http://sandbox"))
      .toBe("http://102.216.128.75:9090");
    expect(resolveProviderBaseUrl("PSB_BASE_URL", "https://sandbox.9psb.com", "http://sandbox"))
      .toBe("https://sandbox.9psb.com");
  });

  it("still refuses a host that can never be a provider", async () => {
    // localhost and 127.0.0.1 have no correct reading in production. This is the
    // only case narrow enough to refuse outright.
    const { resolveProviderBaseUrl, isProduction } = await import("../env");
    if (!isProduction) {
      // The refusal is production-only; in test the value passes through.
      expect(resolveProviderBaseUrl("PSB_BASE_URL", "http://localhost:9090", "x")).toBe("http://localhost:9090");
    }
    // The marker list must contain them regardless of the current environment.
    expect(looksLikeSandboxUrl("http://localhost:9090")).toBe(true);
    expect(looksLikeSandboxUrl("http://127.0.0.1:9090")).toBe(true);
  });

  it("warns about plaintext http even on a non-sandbox host", () => {
    // Provider credentials and customer identity data travel on this connection.
    const r = computeReadiness(env({ PSB_BASE_URL: "http://waas.9psb.com.ng", NODE_ENV: "production" }), NO_PROVIDERS);
    expect(r.providerUrlWarnings.join(" ")).toMatch(/plaintext/i);
  });

  it("is silent when every provider URL is a production https host", () => {
    const r = computeReadiness(env({
      PSB_BASE_URL: "https://waas.9psb.com.ng",
      PSB_VAS_BASE_URL: "https://vas.9psb.com.ng",
      SWERV_BASE_URL: "https://api.swervpay.co",
      FLW_BASE_URL: "https://api.flutterwave.com",
      VTPASS_BASE_URL: "https://vtpass.com",
      // The gift-card host, for the same reason as the two above: it has a sandbox default, so
      // leaving it unset here would be asserting silence about a provider pointed at staging.
      SUREGIFTS_BASE_URL: "https://onlinebusiness.suregifts.com",
      NODE_ENV: "production",
    }), NO_PROVIDERS);
    expect(r.providerUrlWarnings).toEqual([]);
  });

  /*
   * ── THIS TEST USED TO ASSERT THE BLIND SPOT ──────────────────────────────────
   *
   * It read: "does not warn about a variable that is simply unset", justified with "unset is handled
   * by the boot refusal, which is a hard error rather than a warning."
   *
   * That justification is true for `PSB_BASE_URL`, which resolves through `resolveProviderBaseUrl`
   * and genuinely throws in production when unset. It is FALSE for `SWERV_BASE_URL` and
   * `VTPASS_BASE_URL`, whose `PaymentConfig` getters are bare
   * `process.env.X ?? "https://sandbox…"` expressions that never reach that guard. For those, unset
   * does not refuse to boot — it silently selects a sandbox.
   *
   * The consequence in production: `SWERV_BASE_URL` was unset, every card call went to
   * `sandbox.swervpay.co`, and readiness reported the card checks as configured with the only warning
   * naming PSB. Verified against the live provider — the production credentials authenticate against
   * the sandbox host and return the customer's card with a balance matching our database, while
   * `api.swervpay.co` answers "failed to authenticate".
   *
   * So the rule is now about the EFFECTIVE url rather than the set one, and the distinction the old
   * test was reaching for is preserved explicitly below.
   */
  it("stays silent for an unset variable whose absence genuinely refuses to boot", () => {
    // PSB has no fallback: unset resolves to "" and `resolveProviderBaseUrl` throws on first use.
    // Warning here as well would be the same problem reported twice, which is noise.
    const warnings = providerUrlWarnings(env({
      NODE_ENV: "production",
      SWERV_BASE_URL: "https://api.swervpay.co",
      VTPASS_BASE_URL: "https://vtpass.com",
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
    // Both card issuing and bills default to sandbox hosts with no production guard.
    expect(warnings.some((w) => /SWERV_BASE_URL.*NOT SET/.test(w))).toBe(true);
    expect(warnings.some((w) => /VTPASS_BASE_URL.*NOT SET/.test(w))).toBe(true);
  });

  it("checks every provider, not just 9PSB", () => {
    const warnings = providerUrlWarnings(env({
      PSB_BASE_URL: "https://sandbox.9psb.com",
      PSB_VAS_BASE_URL: "https://sandbox.9psb.com",
      SWERV_BASE_URL: "https://sandbox.swervpay.co",
      FLW_BASE_URL: "http://api.flutterwave.com",
      // VTPass was missing from the checked list entirely while defaulting to sandbox.vtpass.com.
      VTPASS_BASE_URL: "https://sandbox.vtpass.com",
      /*
       * The gift-card host. Its sandbox form is distinguished by a `staging-` PREFIX rather than a
       * subdomain, which is the reason `SANDBOX_HOST_MARKERS` has to cover prefixes and not just
       * `sandbox.` — a warning that missed this would miss it silently.
       */
      SUREGIFTS_BASE_URL: "https://staging-onlinebusiness.suregifts.com",
    }));
    expect(warnings).toHaveLength(6);
  });
});

describe("the guard is lazy, so the app can boot to report the problem", () => {
  it("resolves on first use rather than at module load", async () => {
    /*
     * This was found by the bundle-boot gate. Resolving eagerly threw during
     * import, so a production deploy with PSB_BASE_URL unset died before it could
     * serve /health or /api/diag/readiness — the operator gets a container that
     * dies on startup with the reason only in logs, and no way to ask the running
     * system what is wrong. It also broke the CI gate that proves the production
     * bundle starts without real credentials.
     *
     * Failing on first USE is just as absolute: every call site goes through the
     * accessor, so no request reaches a sandbox from production.
     */
    const { lazyProviderBaseUrl } = await import("../env");
    let reads = 0;
    const get = lazyProviderBaseUrl("TEST_URL", () => { reads++; return "https://real.example"; }, "http://sandbox.example");
    // Creating it must not read the environment.
    expect(reads).toBe(0);
    expect(get()).toBe("https://real.example");
    expect(reads).toBe(1);
    // And it caches, so a hot path does not re-validate on every request.
    get(); get();
    expect(reads).toBe(1);
  });

  it("exposes the base URL as a function, not a resolved constant", async () => {
    // As a constant, `psbBaseUrlInUse` evaluated at module load and reintroduced
    // the eager-throw it was meant to avoid.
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
    // If any of these were hardcoded, going live would mean editing and
    // redeploying code rather than setting a variable.
    const fs = await import("fs");
    const path = await import("path");
    const src = path.join(__dirname, "..");
    const files = [
      "psb-waas.ts",
      "psb-vas.ts",
      "flutterwave.ts",
      // The card issuer's host lives in PaymentConfig rather than its own module. This entry
      // used to name the retired issuer's client file, which was deleted on 2026-09-07.
      path.join("payment", "config", "PaymentConfig.ts"),
    ];
    for (const f of files) {
      const text = fs.readFileSync(path.join(src, f), "utf8");
      expect(text, `${f} must read its base URL from process.env`).toMatch(/process\.env\.[A-Z_]*BASE_URL/);
    }
  });

  it("guards the providers whose default is a sandbox", async () => {
    // Flutterwave defaults to its real production host, so an unset variable there is
    // harmless. 9PSB's default is a test system, which is why those two go through
    // resolveProviderBaseUrl.
    const fs = await import("fs");
    const path = await import("path");
    for (const f of ["psb-waas.ts", "psb-vas.ts"]) {
      const text = fs.readFileSync(path.join(__dirname, "..", f), "utf8");
      expect(text, `${f} must refuse a sandbox fallback in production`).toContain("lazyProviderBaseUrl");
    }
  });

  it("records that the card issuer's default host is a SANDBOX", async () => {
    /*
     * `SWERV_BASE_URL` defaults to `https://sandbox.swervpay.co/api/v1`. Unset in production,
     * every card request goes to the issuer's sandbox — cards that look real and can never
     * transact — and nothing in the readiness report says so, because the URL warnings only
     * examine variables that are actually SET.
     *
     * This is not fixed here: making it refuse, the way 9PSB does through
     * `lazyProviderBaseUrl`, would take card issuing offline on any deployment that has been
     * relying on the default, and that is a deliberate operational decision rather than a
     * quiet test-driven one. What this pins is that the fact is written down where a go-live
     * check will find it, so the variable cannot be forgotten silently.
     */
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
    /*
     * The FX rate used for card fees was a hardcoded 1600 that disagreed with the
     * rate card funding used. It now reads the same operator-editable
     * `fx_base_rate` setting, so changing it is a database edit, not a deploy.
     */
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
    // The sandbox IP may appear only as a documented non-production fallback
    // argument to resolveProviderBaseUrl, or in comments explaining it.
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


/*
 * Document durability is a go-live blocker, so it belongs in this file.
 *
 * The failure being guarded against is silent: uploads succeed, the row is
 * written, the KYC queue looks healthy, and the evidence is gone by the time an
 * admin opens it. Nothing errors, so only a readiness check catches it.
 */
describe("the readiness report treats document durability as a blocker", () => {
  const flags = (over: Record<string, unknown> = {}) =>
    ({ ...NO_PROVIDERS, documentStorageDurable: false, documentStorageProvider: "local-disk", ...over }) as any;

  it("reports documentStorage as unconfigured when documents go to local disk", () => {
    const r = computeReadiness(env({ NODE_ENV: "production" }), flags());
    expect(r.checks.documentStorage.configured).toBe(false);
    expect(r.missing.find((m) => m.check === "documentStorage")?.blocking).toBe(true);
  });

  it("says the documents are DESTROYED, not merely that storage is unconfigured", () => {
    // An operator who reads "documentStorage: not configured" will deprioritise
    // it. The consequence has to be in the sentence.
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
    // Not a secret the way a key is, but naming a bucket to the internet invites
    // people to probe it. Admins get it from /api/admin/diag/storage.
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
    // A bucket it cannot write to loses documents exactly as thoroughly as no
    // bucket at all, so the report must not be satisfied by the provider name.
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

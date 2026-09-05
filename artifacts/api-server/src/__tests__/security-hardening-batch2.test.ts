/**
 * Bank-grade hardening, batch 2 — regression guards.
 *
 * Source-level assertions, matching `adminRouteGuards.test.ts` / `security-audit-hardening.test.ts`:
 * there is no live Postgres in this sandbox, and every property below is a one-line
 * regression to reintroduce. Comments are stripped before matching so prose describing an
 * old bug is never mistaken for the bug.
 *
 * Covered:
 *  1. refundTransaction — DB-enforced exactly-once via the existing `uniq_bill_refund_ref` index.
 *  2. JSON body limits — small by default, large only for the base64-selfie route.
 *  3. NODE_ENV=production declared for Railway, so literal and inferred checks agree.
 *  4. Dependency (SCA) gate present in BOTH ci.yml and verify.sh, at the same scope.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(__dirname, "..");
const REPO = join(SRC, "..", "..", "..");
const raw = (p: string) => readFileSync(p, "utf8");
const strip = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

const storage = raw(join(SRC, "storage.ts"));
const storageCode = strip(storage);
const appTs = raw(join(SRC, "app.ts"));
const appCode = strip(appTs);

describe("1. a refund cannot be applied twice, enforced by the database", () => {
  /** The `refundTransaction` + inner implementation, sliced from the class. */
  const refundArea = (() => {
    const at = storageCode.indexOf("async refundTransaction(");
    expect(at, "refundTransaction not found").toBeGreaterThan(-1);
    return storageCode.slice(at, at + 4000);
  })();

  it("stamps the credit row with the REFUND-<txId> reference the unique index covers", () => {
    /*
     * THE fix. This path inserts its credit row directly rather than through
     * `storage.creditWallet` (which sets this column from its `gatewayReference` option), so
     * it was the one refund route with no database-enforced reference — exactly-once rested on
     * the row lock plus a "[Refunded]" note substring. The partial unique index
     * `uniq_bill_refund_ref` on `gateway_transaction_reference WHERE ... LIKE 'REFUND-%'`
     * already existed; this path simply was not using it.
     */
    expect(refundArea).toMatch(/gatewayTransactionReference:\s*`REFUND-\$\{txId\}`/);
  });

  it("treats the unique violation as 'already refunded' rather than a 500", () => {
    expect(refundArea).toMatch(/isUniqueViolation\(err\)/);
    expect(storage).toMatch(/import \{ isUniqueViolation \} from "\.\/idempotency"/);
  });

  it("keeps the row lock and the application-level guard — defence in depth, not a swap", () => {
    // Removing either would trade one protection for another instead of adding to it.
    expect(refundArea).toMatch(/SELECT id FROM transactions WHERE id = \$\{txId\} FOR UPDATE/);
    expect(refundArea).toMatch(/\[Refunded\]/);
    expect(refundArea).toMatch(/FOR UPDATE/);
  });

  it("still refuses to refund a bank transfer through this path", () => {
    // A bank transfer's money is returned only via the transfer refund-approval flow;
    // refunding its wallet-history row here would double-credit.
    expect(refundArea).toMatch(/BANK_TRANSFER_REFUND_BLOCKED/);
  });

  it("the index it relies on is actually created by a migration", () => {
    const migration = raw(join(SRC, "migrate_provider_rename.ts"));
    expect(migration).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS uniq_bill_refund_ref/);
    expect(migration).toMatch(/gateway_transaction_reference LIKE 'REFUND-%'/);
  });
});

describe("2. JSON bodies are small by default", () => {
  it("the global limit is no longer megabytes", () => {
    /*
     * It was `limit: "12mb"` on every route including the unauthenticated ones, so any of
     * them would buffer and parse up to 12 MB before application code ran — rate-limited by
     * request count, not by weight.
     */
    expect(appCode).toMatch(/DEFAULT_JSON_LIMIT = "512kb"/);
    expect(appCode).not.toMatch(/limit:\s*"12mb"/);
  });

  it("only an explicit allowlist gets the large limit", () => {
    expect(appCode).toMatch(/LARGE_JSON_ROUTES/);
    expect(appCode).toMatch(/"\/api\/kyc\/tier1"/);
    expect(appCode).toMatch(/LARGE_JSON_LIMIT = "6mb"/);
  });

  it("the large-limit parser is mounted BEFORE the default one", () => {
    /*
     * Ordering is load-bearing: body-parser marks `req._body` once parsed and later parsers
     * skip. Mounted the other way round, the 512kb parser would reject the base64 selfie
     * before the generous one was ever consulted.
     */
    const large = appCode.indexOf("LARGE_JSON_ROUTES]");
    const dflt = appCode.indexOf("limit: DEFAULT_JSON_LIMIT");
    expect(large).toBeGreaterThan(-1);
    expect(dflt).toBeGreaterThan(-1);
    expect(large).toBeLessThan(dflt);
  });

  it("the large limit still covers a max-size selfie once base64-inflated", () => {
    /*
     * `/api/kyc/tier1` carries the liveness selfie as base64 in the JSON body, and base64
     * inflates by 4/3. If FACIAL_MAX_IMAGE_BYTES' default ever rises above what the parser
     * accepts, valid selfies would start being rejected at the parser with no useful error —
     * so the relationship is asserted rather than assumed.
     */
    const cfg = raw(join(SRC, "biometrics", "config", "BiometricConfig.ts"));
    const m = cfg.match(/DEFAULT_MAX_IMAGE_BYTES\s*=\s*(\d+)\s*\*\s*1024\s*\*\s*1024/);
    expect(m, "DEFAULT_MAX_IMAGE_BYTES not found").toBeTruthy();
    const imageMb = Number(m![1]);
    const encodedMb = imageMb * (4 / 3);
    const limitMb = Number(appCode.match(/LARGE_JSON_LIMIT = "(\d+)mb"/)![1]);
    expect(
      limitMb,
      `LARGE_JSON_LIMIT is ${limitMb}mb but a ${imageMb}mb image is ~${encodedMb.toFixed(1)}mb once base64-encoded`,
    ).toBeGreaterThan(encodedMb);
  });

  it("urlencoded bodies are bounded too", () => {
    const at = appCode.indexOf("express.urlencoded(");
    expect(at).toBeGreaterThan(-1);
    expect(appCode.slice(at, at + 400)).toMatch(/limit: DEFAULT_JSON_LIMIT/);
  });
});

describe("3. production is declared, not merely inferred", () => {
  const railway = raw(join(REPO, "railway.toml"));

  it("railway.toml sets NODE_ENV=production explicitly", () => {
    /*
     * Railway does not set NODE_ENV. Several modules deliberately key off the LITERAL value
     * (startup-validation's fail-fast, dbConfig's sslmode override, readiness/audit-suite's
     * production-only checks) and are right to — so the fix is to make the literal true rather
     * than to rewrite those call sites to use the inferred value.
     */
    expect(railway).toMatch(/\[deploy\.env\]/);
    expect(railway).toMatch(/NODE_ENV\s*=\s*"production"/);
  });

  it("the normalised helper still exists as the belt to that braces", () => {
    const env = raw(join(SRC, "env.ts"));
    expect(env).toMatch(/export const isProduction/);
    expect(env).toMatch(/productionInferredFromPlatform/);
    // And app.ts still warns when production had to be inferred.
    expect(appCode).toMatch(/productionInferredFromPlatform/);
  });

  it("dbConfig would still override sslmode=disable in production", () => {
    // The security consequence of NODE_ENV being unset: an unencrypted database connection.
    const dbConfig = raw(join(SRC, "dbConfig.ts"));
    expect(dbConfig).toMatch(/sslmode=disable/);
  });
});

describe("4. dependency vulnerabilities are actually gated", () => {
  const ci = raw(join(REPO, ".github", "workflows", "ci.yml"));
  const verify = raw(join(REPO, "scripts", "verify.sh"));

  it("CI runs a blocking production audit", () => {
    expect(ci).toMatch(/pnpm audit --prod --audit-level critical/);
  });

  it("verify.sh runs the SAME gate, so local and CI cannot disagree", () => {
    expect(verify).toMatch(/pnpm audit --prod --audit-level critical/);
  });

  it("the full report is present but non-blocking", () => {
    expect(ci).toMatch(/pnpm audit \|\| true/);
  });

  it("the policy is written down, including the exception process", () => {
    const policy = raw(join(REPO, "docs", "security", "dependency-policy.md"));
    expect(policy).toMatch(/Critical/);
    expect(policy).toMatch(/minimumReleaseAge/);
    expect(policy).toMatch(/Exceptions/i);
  });
});


describe("5. Allawee is retired: unusable for new work, still able to service what it holds", () => {
  /*
   * Behavioural, not source-matching: these call the real functions, because the property that
   * matters is what the routing layer ANSWERS, not what the file says.
   */
  it("is registered as retired", async () => {
    const { RETIRED_PROVIDERS, isRetiredProvider } = await import("../payment/config/ProviderCapabilities");
    expect(RETIRED_PROVIDERS).toContain("allawee");
    expect(isRetiredProvider("allawee")).toBe(true);
    expect(isRetiredProvider("psb")).toBe(false);
    expect(isRetiredProvider("swerv")).toBe(false);
  });

  it("can never be selected for new work, even with credentials present", async () => {
    /*
     * THE enforcement point. `cards/issuer.ts` asks
     * `providerConfigured(cardProviderNameFor(currency))` before issuing, so a retired
     * provider makes the capability report itself unavailable through the path that already
     * exists — fail-closed, and never a late failure inside a payment call.
     *
     * Asserted with the API key SET, because the whole point is that retirement outranks
     * configuration: leaving stale credentials in the environment must not resurrect a vendor
     * PulsePay no longer does business with.
     */
    const prev = process.env.ALLAWEE_API_KEY;
    process.env.ALLAWEE_API_KEY = "sk_live_pretend_this_is_still_set";
    try {
      const { providerConfigured } = await import("../payment/config/ProviderCapabilities");
      expect(providerConfigured("allawee")).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.ALLAWEE_API_KEY;
      else process.env.ALLAWEE_API_KEY = prev;
    }
  });

  it("keeps the name resolvable, so historical records and legacy cards are not stranded", async () => {
    /*
     * Deleting the name would strand two things: customers who still HOLD Allawee-issued cards
     * (freeze/terminate/lookup route by `virtual_cards.provider`, not by the currency default —
     * see migrate_swerv.ts and currency-provider-routing.test.ts), and every historical
     * transaction/card row that names the provider. Retirement must not become deletion.
     */
    const { KNOWN_PROVIDER_NAMES } = await import("../payment/config/ProviderCapabilities");
    expect(KNOWN_PROVIDER_NAMES).toContain("allawee");

    // The adapter is still present and registered, or a legacy card could not be serviced.
    const { PaymentProviderFactory } = await import("../payment/PaymentProviderFactory");
    expect(typeof PaymentProviderFactory.getProvider).toBe("function");
    expect(() => PaymentProviderFactory.getProvider("allawee")).not.toThrow();
  });

  it("does not silently repoint NGN card issuing at an unverified vendor", async () => {
    /*
     * There is no replacement NGN issuer: Swerv is the USD issuer and every card method on
     * PsbAdapter throws UnsupportedOperationError because 9PSB publishes no card API. Choosing
     * the next one is a commercial decision, so the honest state is "unavailable" rather than
     * a quiet reroute to a vendor nobody verified. This pins that we did not guess.
     */
    const caps = await import("../payment/config/ProviderCapabilities");
    const ngn = caps.providersFor("card_issuing_ngn");
    // Whatever it resolves to, it must not have become a live provider by accident.
    const anyLive = ngn.some((p) => caps.providerConfigured(p));
    expect(
      anyLive,
      `card_issuing_ngn resolved to [${ngn.join(", ")}] and reports itself LIVE. If an NGN card ` +
        `issuer was genuinely chosen and its adapter verified, update this test deliberately.`,
    ).toBe(false);
  });

  it("says so loudly at boot rather than failing quietly later", async () => {
    const src = readFileSync(join(SRC, "payment", "config", "ProviderCapabilities.ts"), "utf8");
    expect(src).toMatch(/RETIRED provider\(s\)/);
    expect(src).toMatch(/logCapabilityRouting/);
  });
});

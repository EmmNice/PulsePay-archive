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
  const refundArea = (() => {
    const at = storageCode.indexOf("async refundTransaction(");
    expect(at, "refundTransaction not found").toBeGreaterThan(-1);
    return storageCode.slice(at, at + 4000);
  })();

  it("stamps the credit row with the REFUND-<txId> reference the unique index covers", () => {
    expect(refundArea).toMatch(/gatewayTransactionReference:\s*`REFUND-\$\{txId\}`/);
  });

  it("treats the unique violation as 'already refunded' rather than a 500", () => {
    expect(refundArea).toMatch(/isUniqueViolation\(err\)/);
    expect(storage).toMatch(/import \{ isUniqueViolation \} from "\.\/idempotency"/);
  });

  it("keeps the row lock and the application-level guard — defence in depth, not a swap", () => {
    expect(refundArea).toMatch(/SELECT id FROM transactions WHERE id = \$\{txId\} FOR UPDATE/);
    expect(refundArea).toMatch(/\[Refunded\]/);
    expect(refundArea).toMatch(/FOR UPDATE/);
  });

  it("still refuses to refund a bank transfer through this path", () => {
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
    expect(appCode).toMatch(/DEFAULT_JSON_LIMIT = "512kb"/);
    expect(appCode).not.toMatch(/limit:\s*"12mb"/);
  });

  it("only an explicit allowlist gets the large limit", () => {
    expect(appCode).toMatch(/LARGE_JSON_ROUTES/);
    expect(appCode).toMatch(/"\/api\/kyc\/tier1"/);
    expect(appCode).toMatch(/LARGE_JSON_LIMIT = "6mb"/);
  });

  it("the large-limit parser is mounted BEFORE the default one", () => {
    const large = appCode.indexOf("LARGE_JSON_ROUTES]");
    const dflt = appCode.indexOf("limit: DEFAULT_JSON_LIMIT");
    expect(large).toBeGreaterThan(-1);
    expect(dflt).toBeGreaterThan(-1);
    expect(large).toBeLessThan(dflt);
  });

  it("the large limit still covers a max-size selfie once base64-inflated", () => {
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
  const stack = raw(join(REPO, "infra", "lib", "environment-stack.ts"));
  const dockerfile = raw(join(REPO, "Dockerfile"));

  it("the AWS task and the image both set NODE_ENV=production explicitly", () => {
    expect(stack).toMatch(/NODE_ENV:\s*"production"/);
    expect(dockerfile).toMatch(/ENV NODE_ENV=production/);
  });

  it("the normalised helper still exists as the belt to that braces", () => {
    const env = raw(join(SRC, "env.ts"));
    expect(env).toMatch(/export const isProduction/);
    expect(env).toMatch(/productionInferredFromPlatform/);
    expect(appCode).toMatch(/productionInferredFromPlatform/);
  });

  it("dbConfig would still override sslmode=disable in production", () => {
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

describe("5. retiring a provider and deleting one are different operations", () => {
  it("keeps the retirement mechanism, even with nothing retired", async () => {
    const caps = await import("../payment/config/ProviderCapabilities");
    expect(Array.isArray(caps.RETIRED_PROVIDERS)).toBe(true);
    expect(typeof caps.isRetiredProvider).toBe("function");
    expect(caps.isRetiredProvider("psb")).toBe(false);
    expect(caps.isRetiredProvider("swerv")).toBe(false);
  });

  it("makes retirement outrank configuration, whatever credentials are present", async () => {
    const caps = await import("../payment/config/ProviderCapabilities");
    const retired = caps.RETIRED_PROVIDERS as string[];

    expect(caps.providerConfigured("mock")).toBe(true);
    retired.push("mock");
    try {
      expect(caps.providerConfigured("mock")).toBe(false);
    } finally {
      retired.pop();
    }
    expect(caps.providerConfigured("mock")).toBe(true);
  });

  it("refuses a card whose recorded issuer cannot be resolved, instead of re-addressing it", async () => {
    const cardAdapter = await import("../card_provider_adapter");
    await expect(
      cardAdapter.freezeCard("some-card-id", "USD", "a-provider-we-removed"),
    ).rejects.toThrow(/no longer a provider PulsePay can reach/i);
  });

  it("names no deleted provider in the routing tables", async () => {
    const caps = await import("../payment/config/ProviderCapabilities");
    const { PaymentProviderFactory } = await import("../payment/PaymentProviderFactory");
    const registered = PaymentProviderFactory.listProviders();

    for (const name of caps.KNOWN_PROVIDER_NAMES) {
      if (name === "mock" || caps.isBillsOnlyProvider(name)) continue;
      expect(
        registered,
        `"${name}" is in KNOWN_PROVIDERS but has no registered adapter, so a capability ` +
          `variable naming it would resolve and then fail inside a payment call.`,
      ).toContain(name);
    }
  });

  it("routes NGN card issuing to a contracted issuer, not to one whose card API throws", async () => {
    const caps = await import("../payment/config/ProviderCapabilities");
    const ngn = caps.providersFor("card_issuing_ngn");

    if (process.env.NGN_CARDS_VIA_9PSB !== "true") {
      expect(
        ngn,
        `card_issuing_ngn resolved to [${ngn.join(", ")}]. 9PSB publishes no card-issuance API ` +
          `and every card method on PsbAdapter throws, so routing naira there produces a 500 ` +
          `rather than an honest "unavailable".`,
      ).not.toContain("psb");
    }
    expect(ngn.length).toBeGreaterThan(0);
  });

  it("says so loudly at boot rather than failing quietly later", async () => {
    const src = readFileSync(join(SRC, "payment", "config", "ProviderCapabilities.ts"), "utf8");
    expect(src).toMatch(/RETIRED provider\(s\)/);
    expect(src).toMatch(/logCapabilityRouting/);
  });
});

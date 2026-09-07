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


/**
 * 5. Provider retirement, and provider DELETION, are different operations.
 *
 * ## What this section used to pin, and why it changed
 *
 * It pinned that a retired card issuer stayed RESOLVABLE — the name in `ProviderName`, the
 * adapter registered — on two arguments: customers still held cards at it, and historical rows
 * named it. `getProvider(<a retired vendor>)` not throwing was asserted here deliberately, so that
 * deleting the adapter would fail this suite rather than strand a real card.
 *
 * That guard did its job. On 2026-09-07 the deletion was proposed, this test forced the
 * question, and production was audited before anything was removed:
 *
 *   - every `virtual_cards` row was `swerv` or NULL, and every NULL one was a fabricated
 *     `MOCK-` card that had never been at any issuer;
 *   - no `provider_customers`, `card_webhook_events` or `card_failures` row named it.
 *
 * Both arguments had stopped being true, so the adapter went. What the suite pins now is the
 * property that replaces them, and it is the more important one: a card recording an issuer we
 * cannot resolve must be REFUSED, never re-addressed to a different issuer.
 *
 * Behavioural, not source-matching: these call the real functions, because what matters is what
 * the routing layer ANSWERS.
 */
describe("5. retiring a provider and deleting one are different operations", () => {
  it("keeps the retirement mechanism, even with nothing retired", async () => {
    /*
     * `RETIRED_PROVIDERS` is empty and stays. It is the stage between "stop sending new work"
     * and "delete the adapter", and the next provider PulsePay retires will need it while real
     * customer cards are still sitting at a vendor being switched off. Rebuilding it then, under
     * that pressure, is how cards get stranded.
     */
    const caps = await import("../payment/config/ProviderCapabilities");
    expect(Array.isArray(caps.RETIRED_PROVIDERS)).toBe(true);
    expect(typeof caps.isRetiredProvider).toBe("function");
    expect(caps.isRetiredProvider("psb")).toBe(false);
    expect(caps.isRetiredProvider("swerv")).toBe(false);
  });

  it("makes retirement outrank configuration, whatever credentials are present", async () => {
    /*
     * THE enforcement point, asserted against the real function rather than the list.
     * `cards/issuer.ts` asks `providerConfigured(cardProviderNameFor(currency))` before issuing,
     * so a retired provider makes the capability report itself unavailable through the path that
     * already exists — fail-closed, never a late failure inside a payment call.
     *
     * Driven by retiring a LIVE provider for the duration of the test. That is the only way to
     * prove the gate still bites now the list is empty: a provider with real credentials, which
     * `providerConfigured` would otherwise call available, must answer false purely because it
     * is retired.
     */
    const caps = await import("../payment/config/ProviderCapabilities");
    const retired = caps.RETIRED_PROVIDERS as string[];

    expect(caps.providerConfigured("mock")).toBe(true); // needs no credentials
    retired.push("mock");
    try {
      expect(caps.providerConfigured("mock")).toBe(false);
    } finally {
      retired.pop();
    }
    expect(caps.providerConfigured("mock")).toBe(true);
  });

  it("refuses a card whose recorded issuer cannot be resolved, instead of re-addressing it", async () => {
    /*
     * The guarantee that replaced "keep the name resolvable".
     *
     * `card_provider_adapter.getCardProvider` used to `console.warn` and fall through to
     * currency routing for an unrecognised `virtual_cards.provider`. After an adapter deletion
     * that means one issuer's card id being sent to another: best case a 404 that marks a
     * healthy card FAILED, worst case that id means something at the other issuer.
     *
     * This is the test that makes deleting an adapter safe, in the way that
     * `getProvider(...) not.toThrow()` used to make it unsafe.
     */
    const cardAdapter = await import("../card_provider_adapter");
    await expect(
      cardAdapter.freezeCard("some-card-id", "USD", "a-provider-we-removed"),
    ).rejects.toThrow(/no longer a provider PulsePay can reach/i);
  });

  it("names no deleted provider in the routing tables", async () => {
    /*
     * `KNOWN_PROVIDERS` feeding a name the factory cannot resolve is the specific shape of the
     * old bug: `providersFor` would accept it from an env var, `providerConfigured` would be
     * asked about it, and the failure would land inside a payment call.
     */
    const caps = await import("../payment/config/ProviderCapabilities");
    const { PaymentProviderFactory } = await import("../payment/PaymentProviderFactory");
    const registered = PaymentProviderFactory.listProviders();

    for (const name of caps.KNOWN_PROVIDER_NAMES) {
      // `mock` is registered only by tests, and `vtpass` serves bills through a different path
      // and is refused for every other capability by BILLS_ONLY_PROVIDERS.
      if (name === "mock" || caps.isBillsOnlyProvider(name)) continue;
      expect(
        registered,
        `"${name}" is in KNOWN_PROVIDERS but has no registered adapter, so a capability ` +
          `variable naming it would resolve and then fail inside a payment call.`,
      ).toContain(name);
    }
  });

  it("routes NGN card issuing to a contracted issuer, not to one whose card API throws", async () => {
    /*
     * This used to assert that NGN issuing reported itself UNAVAILABLE, because there was no
     * naira agreement and the honest answer was "you cannot have one" rather than a quiet
     * reroute to an unverified vendor. It invited its own revision: "if an NGN card issuer was
     * genuinely chosen and its adapter verified, update this test deliberately."
     *
     * That happened — Swerv's Verve product, contracted 2026-09-07 — so the assertion has
     * moved to the thing that is still dangerous: naira must not resolve to 9PSB, whose every
     * card method throws `UnsupportedOperationError`, which would turn a card request into an
     * unclassified 500 instead of "not available".
     */
    const caps = await import("../payment/config/ProviderCapabilities");
    const ngn = caps.providersFor("card_issuing_ngn");

    // NGN_CARDS_VIA_9PSB can legitimately redirect here, so the check is conditional on it.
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

/**
 * ALLOW_TEST_MODE must be inert in production.
 *
 * ## What was found
 *
 * The LIVE production deployment was running with `ALLOW_TEST_MODE=true`
 * (confirmed via /api/diag/readiness: `fabricatedDataSwitches.testModeWalletFunding: true`
 * with `nodeEnvNormalised: "production"`).
 *
 * Several switches were guarded by `process.env.ALLOW_TEST_MODE === "true"` and
 * nothing else. The most serious was `POST /api/auth/test-verify`, which marks an
 * account email-verified on nothing but a posted email address, is
 * unauthenticated, and was therefore reachable in production: anyone who knew a
 * pending customer's email could complete their signup verification without ever
 * receiving the OTP.
 *
 * This was verified against the live host, non-destructively, by posting an email
 * that cannot exist. It answered `404 "No account found for this email."` rather
 * than `403 "Test mode is not enabled."` — proving the guard had passed and only
 * the account lookup stopped it.
 *
 * The function emitting the fixed sandbox OTP carried a comment asserting it was
 * "impossible in production, where ALLOW_TEST_MODE is off". That was not true of
 * the running system.
 *
 * ## The fix these tests pin
 *
 * Every switch that fabricates state now requires BOTH the flag AND a
 * non-production environment. An operator flag is the wrong single line of defence
 * for something that fabricates identity or money: flags get copied between
 * environments, and the cost of getting it wrong is not symmetric.
 *
 * This is the same shape as the KYC Tier 1 fix (`KYC_MAY_BE_SIMULATED`), and the
 * source-level test at the end exists to stop the bare pattern coming back.
 */

import { describe, it, expect } from "vitest";
import { isTestModeAllowed, isTestModeRefused } from "../env";
import { computeReadiness } from "../readiness";

/** Every provider flag off — irrelevant here, but computeReadiness requires them. */
const NO_PROVIDERS = {
  psbWaasEnabled: false,
  psbVasEnabled: false,
  psbInboundEnabled: false,
  allaweeEnabled: false,
  flutterwaveEnabled: false,
} as any;

const env = (over: Record<string, string | undefined>): NodeJS.ProcessEnv =>
  ({ ...over }) as NodeJS.ProcessEnv;

describe("test mode requires the flag AND a non-production environment", () => {
  it("is allowed in development with the flag on", () => {
    expect(isTestModeAllowed(env({ ALLOW_TEST_MODE: "true", NODE_ENV: "development" }))).toBe(true);
  });

  it("is REFUSED in production even with the flag on", () => {
    // The exact configuration the live deployment was found in.
    expect(isTestModeAllowed(env({ ALLOW_TEST_MODE: "true", NODE_ENV: "production" }))).toBe(false);
  });

  it("is refused in production regardless of stray whitespace or casing in NODE_ENV", () => {
    // A trailing space in NODE_ENV has already silently disabled cookie Secure,
    // HSTS and production logging on this deployment once. It must not be able to
    // re-enable test mode either.
    for (const nodeEnv of ["production ", " production", "Production", "PRODUCTION", "production\n"]) {
      expect(
        isTestModeAllowed(env({ ALLOW_TEST_MODE: "true", NODE_ENV: nodeEnv })),
        `NODE_ENV=${JSON.stringify(nodeEnv)} must still be production`,
      ).toBe(false);
    }
  });

  it("is off when the flag is absent or not exactly 'true'", () => {
    for (const flag of [undefined, "", "false", "1", "TRUE", "yes", "on"]) {
      expect(isTestModeAllowed(env({ ALLOW_TEST_MODE: flag, NODE_ENV: "development" }))).toBe(false);
    }
  });

  it("reports the refusal separately, so a stray flag is visible", () => {
    // An operator who set the flag believes the shortcuts work. Silently ignoring
    // it would leave them debugging the wrong thing.
    expect(isTestModeRefused(env({ ALLOW_TEST_MODE: "true", NODE_ENV: "production" }))).toBe(true);
    expect(isTestModeRefused(env({ ALLOW_TEST_MODE: "true", NODE_ENV: "development" }))).toBe(false);
    expect(isTestModeRefused(env({ NODE_ENV: "production" }))).toBe(false);
  });

  it("never reports both allowed and refused", () => {
    for (const nodeEnv of ["production", "development", "staging", undefined]) {
      for (const flag of ["true", "false", undefined]) {
        const e = env({ ALLOW_TEST_MODE: flag, NODE_ENV: nodeEnv });
        expect(isTestModeAllowed(e) && isTestModeRefused(e)).toBe(false);
      }
    }
  });
});

describe("the readiness report tells the truth about fabricated data", () => {
  it("does not report fabricated data as active when production refuses the flag", () => {
    // It previously read the flag alone, so a production deployment with a stray
    // ALLOW_TEST_MODE=true reported fabricated data as ACTIVE when the shortcuts
    // are in fact refused. Both facts now appear.
    const r = computeReadiness(env({ ALLOW_TEST_MODE: "true", NODE_ENV: "production" }), NO_PROVIDERS);
    expect(r.fabricatedDataSwitches.testModeWalletFunding).toBe(false);
    expect(r.fabricatedDataSwitches.testModeRequestedButRefused).toBe(true);
    expect(r.fabricatedDataSwitches.anyActive).toBe(false);
  });

  it("does report it as active in a sandbox, where it genuinely is", () => {
    const r = computeReadiness(env({ ALLOW_TEST_MODE: "true", NODE_ENV: "development" }), NO_PROVIDERS);
    expect(r.fabricatedDataSwitches.testModeWalletFunding).toBe(true);
    expect(r.fabricatedDataSwitches.anyActive).toBe(true);
    expect(r.fabricatedDataSwitches.testModeRequestedButRefused).toBe(false);
  });

  /*
   * ── Rewritten, because this test asserted the defect ──────────────────────────
   *
   * It was:
   *
   *     const r = computeReadiness(
   *       env({ ALLOW_MOCK_CARDS: "true", ALLOW_TEST_MODE: "true", NODE_ENV: "production" }),
   *       NO_PROVIDERS,
   *     );
   *     expect(r.fabricatedDataSwitches.mockVirtualCards).toBe(true);
   *     expect(r.fabricatedDataSwitches.anyActive).toBe(true);
   *
   * `mockVirtualCards` now reports the EFFECTIVE value — `ALLOW_MOCK_CARDS=true` AND not
   * production — which is the same gate `PaymentConfig.mockCardsAllowed` applies. In
   * production, mocking is refused, so the old expectation asked the report to claim card
   * details were being fabricated while the adapter was issuing entirely real cards.
   *
   * Three pieces of evidence that the old assertion was wrong rather than the new behaviour:
   *
   *   1. The first test in this same describe block establishes the opposite convention for
   *      the sibling switch: in production, `testModeWalletFunding` is false,
   *      `testModeRequestedButRefused` is true, and `anyActive` is false. Mock cards were
   *      simply never brought in line.
   *   2. The very next describe block — "mock virtual cards are also environment-gated" —
   *      says in its own comment that ALLOW_MOCK_CARDS is off in production and the adapter
   *      "refuses to fabricate cards in production even with ALLOW_MOCK_CARDS set".
   *   3. A readiness report that cries wolf about one switch is a report an operator stops
   *      trusting about the others. Pointing an investigation at fabricated card data that
   *      does not exist is worse than saying nothing.
   *
   * The test's INTENT — the two switches are independent, and one being off must not mask
   * the other — is real and worth keeping. It just cannot be demonstrated in production,
   * where both are refused. So it is now demonstrated where they genuinely differ.
   */
  it("still flags mock cards independently of the test-mode switch", () => {
    // Development: mock cards ON, test mode OFF. If one masked the other this would be false.
    const r = computeReadiness(
      env({ ALLOW_MOCK_CARDS: "true", ALLOW_TEST_MODE: "false", NODE_ENV: "development" }),
      NO_PROVIDERS,
    );
    expect(r.fabricatedDataSwitches.mockVirtualCards).toBe(true);
    expect(r.fabricatedDataSwitches.testModeWalletFunding).toBe(false);
    expect(r.fabricatedDataSwitches.anyActive).toBe(true);
  });

  it("and independently in the other direction", () => {
    // The mirror: test mode ON, mock cards OFF.
    const r = computeReadiness(
      env({ ALLOW_MOCK_CARDS: "false", ALLOW_TEST_MODE: "true", NODE_ENV: "development" }),
      NO_PROVIDERS,
    );
    expect(r.fabricatedDataSwitches.mockVirtualCards).toBe(false);
    expect(r.fabricatedDataSwitches.testModeWalletFunding).toBe(true);
    expect(r.fabricatedDataSwitches.anyActive).toBe(true);
  });

  it("reports mock cards as refused, not active, when production rejects the flag", () => {
    /*
     * The behaviour the old assertion inverted, and the reason `mockCardsRefusedIn` exists
     * alongside `mockCardsAllowedIn` — mirroring the `isTestModeAllowed` /
     * `isTestModeRefused` pair this file already tests above.
     *
     * BOTH facts are reported: the shortcut is not active (so no investigation), and the
     * flag IS set (so the deployment still gets told to remove it).
     */
    const r = computeReadiness(
      env({ ALLOW_MOCK_CARDS: "true", ALLOW_TEST_MODE: "true", NODE_ENV: "production" }),
      NO_PROVIDERS,
    );
    expect(r.fabricatedDataSwitches.mockVirtualCards).toBe(false);
    expect(r.fabricatedDataSwitches.mockVirtualCardsRequestedButRefused).toBe(true);
    expect(r.fabricatedDataSwitches.testModeWalletFunding).toBe(false);
    expect(r.fabricatedDataSwitches.testModeRequestedButRefused).toBe(true);
    // Nothing is being fabricated, so nothing is active.
    expect(r.fabricatedDataSwitches.anyActive).toBe(false);
  });
});

describe("mock virtual cards are also environment-gated", () => {
  it("refuses to fabricate cards in production even with ALLOW_MOCK_CARDS set", async () => {
    // Not an active hole — ALLOW_MOCK_CARDS is off in production — but it had the
    // same structural weakness as ALLOW_TEST_MODE, and ALLOW_TEST_MODE proved that
    // a flag-only guard does reach production on this deployment.
    //
    // A mocked card in production hands a real customer a real-looking PAN for a
    // card that does not exist at the issuer and can never transact.
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(
      path.join(__dirname, "..", "payment", "config", "PaymentConfig.ts"),
      "utf8",
    );
    const getter = src.slice(src.indexOf("get mockCardsAllowed"));
    expect(getter.slice(0, 200)).toMatch(/!isProduction/);
  });

  it("gates test-mode card funding through the shared helper", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(
      path.join(__dirname, "..", "payment", "config", "PaymentConfig.ts"),
      "utf8",
    );
    const getter = src.slice(src.indexOf("get allowTestMode"));
    expect(getter.slice(0, 120)).toMatch(/testModeAllowed/);
  });
});

describe("no fabricating switch is guarded by the flag alone", () => {
  /**
   * Source-level check. The bug was not that a check was wrong, it was that the
   * check was INCOMPLETE in several places at once — so the thing worth asserting
   * is the absence of the bare pattern, not the behaviour of any one route.
   */
  /**
   * Reads the raw flag on purpose. Each entry must fabricate NO state.
   *
   * `psbIdentityDiagGuard` is super-admin only, touches no user row, grants no
   * tier, and forwards a real BVN to 9PSB to read back the provider's own answer.
   * It is a troubleshooting tool that is more useful in production than in
   * sandbox. The allowlist is deliberately explicit so adding to it is a
   * conscious decision rather than a silent one.
   */
  const RAW_FLAG_ALLOWLIST = ["psbIdentityDiagGuard"];

  it("uses testModeAllowed rather than a raw ALLOW_TEST_MODE comparison", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const src = path.join(__dirname, "..");

    const FILES = ["localAuth.ts", "routes/routes.ts", "readiness.ts", "app.ts"];
    const offenders: string[] = [];

    for (const file of FILES) {
      const text = fs.readFileSync(path.join(src, file), "utf8");
      // Strip block and line comments: prose legitimately names the variable,
      // including the comments explaining this very fix.
      const code = text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
      const lines = code.split("\n");

      lines.forEach((line, i) => {
        const withoutLineComment = line.split("//")[0];
        if (!/process\.env\.ALLOW_TEST_MODE/.test(withoutLineComment)) return;

        // Allowlisted call sites are identified by the enclosing declaration
        // appearing shortly before the guard.
        const context = lines.slice(Math.max(0, i - 6), i + 1).join("\n");
        if (RAW_FLAG_ALLOWLIST.some((name) => context.includes(name))) return;

        offenders.push(`${file}:${i + 1}  ${line.trim()}`);
      });
    }

    expect(
      offenders,
      "These guard on process.env.ALLOW_TEST_MODE directly. Use testModeAllowed from " +
        "./env, which also requires a non-production environment — the production " +
        "deployment was found running with this flag set:\n" + offenders.join("\n"),
    ).toEqual([]);
  });

  it("keeps the sandbox OTP hint out of production responses", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const text = fs.readFileSync(path.join(__dirname, "..", "routes", "routes.ts"), "utf8");
    // Both helpers must be gated by the combined check.
    expect(text).toMatch(/sandboxOtpHintSuffix\(\)[\s\S]{0,160}testModeAllowed/);
    expect(text).toMatch(/sandboxOtpForClient\(\)[\s\S]{0,160}testModeAllowed/);
  });

  it("keeps /api/auth/test-verify behind the combined check", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const text = fs.readFileSync(path.join(__dirname, "..", "localAuth.ts"), "utf8");
    const idx = text.indexOf("/api/auth/test-verify");
    expect(idx).toBeGreaterThan(-1);
    // The guard must appear within the handler that follows the route.
    expect(text.slice(idx, idx + 500)).toMatch(/if \(!testModeAllowed\)/);
  });
});

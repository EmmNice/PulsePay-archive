import { describe, it, expect } from "vitest";
import { isTestModeAllowed, isTestModeRefused } from "../env";
import { computeReadiness } from "../readiness";

const NO_PROVIDERS = {
  psbWaasEnabled: false,
  psbVasEnabled: false,
  psbInboundEnabled: false,
  flutterwaveEnabled: false,
} as any;

const env = (over: Record<string, string | undefined>): NodeJS.ProcessEnv =>
  ({ ...over }) as NodeJS.ProcessEnv;

describe("test mode requires the flag AND a non-production environment", () => {
  it("is allowed in development with the flag on", () => {
    expect(isTestModeAllowed(env({ ALLOW_TEST_MODE: "true", NODE_ENV: "development" }))).toBe(true);
  });

  it("is REFUSED in production even with the flag on", () => {
    expect(isTestModeAllowed(env({ ALLOW_TEST_MODE: "true", NODE_ENV: "production" }))).toBe(false);
  });

  it("is refused in production regardless of stray whitespace or casing in NODE_ENV", () => {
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

  it("still flags mock cards independently of the test-mode switch", () => {
    const r = computeReadiness(
      env({ ALLOW_MOCK_CARDS: "true", ALLOW_TEST_MODE: "false", NODE_ENV: "development" }),
      NO_PROVIDERS,
    );
    expect(r.fabricatedDataSwitches.mockVirtualCards).toBe(true);
    expect(r.fabricatedDataSwitches.testModeWalletFunding).toBe(false);
    expect(r.fabricatedDataSwitches.anyActive).toBe(true);
  });

  it("and independently in the other direction", () => {
    const r = computeReadiness(
      env({ ALLOW_MOCK_CARDS: "false", ALLOW_TEST_MODE: "true", NODE_ENV: "development" }),
      NO_PROVIDERS,
    );
    expect(r.fabricatedDataSwitches.mockVirtualCards).toBe(false);
    expect(r.fabricatedDataSwitches.testModeWalletFunding).toBe(true);
    expect(r.fabricatedDataSwitches.anyActive).toBe(true);
  });

  it("reports mock cards as refused, not active, when production rejects the flag", () => {
    const r = computeReadiness(
      env({ ALLOW_MOCK_CARDS: "true", ALLOW_TEST_MODE: "true", NODE_ENV: "production" }),
      NO_PROVIDERS,
    );
    expect(r.fabricatedDataSwitches.mockVirtualCards).toBe(false);
    expect(r.fabricatedDataSwitches.mockVirtualCardsRequestedButRefused).toBe(true);
    expect(r.fabricatedDataSwitches.testModeWalletFunding).toBe(false);
    expect(r.fabricatedDataSwitches.testModeRequestedButRefused).toBe(true);
    expect(r.fabricatedDataSwitches.anyActive).toBe(false);
  });
});

describe("mock virtual cards are also environment-gated", () => {
  it("refuses to fabricate cards in production even with ALLOW_MOCK_CARDS set", async () => {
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
  const RAW_FLAG_ALLOWLIST = ["psbIdentityDiagGuard"];

  it("uses testModeAllowed rather than a raw ALLOW_TEST_MODE comparison", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const src = path.join(__dirname, "..");

    const FILES = ["localAuth.ts", "routes/routes.ts", "readiness.ts", "app.ts"];
    const offenders: string[] = [];

    for (const file of FILES) {
      const text = fs.readFileSync(path.join(src, file), "utf8");
      const code = text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
      const lines = code.split("\n");

      lines.forEach((line, i) => {
        const withoutLineComment = line.split("//")[0];
        if (!/process\.env\.ALLOW_TEST_MODE/.test(withoutLineComment)) return;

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
    expect(text).toMatch(/sandboxOtpHintSuffix\(\)[\s\S]{0,160}testModeAllowed/);
    expect(text).toMatch(/sandboxOtpForClient\(\)[\s\S]{0,160}testModeAllowed/);
  });

  it("keeps /api/auth/test-verify behind the combined check", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const text = fs.readFileSync(path.join(__dirname, "..", "localAuth.ts"), "utf8");
    const idx = text.indexOf("/api/auth/test-verify");
    expect(idx).toBeGreaterThan(-1);
    expect(text.slice(idx, idx + 500)).toMatch(/if \(!testModeAllowed\)/);
  });
});

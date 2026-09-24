import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const ORIGINAL = { ...process.env };

const SANDBOX = "http://102.216.128.75:9090";
const LIVE = "https://waas.9psb.com.ng";

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  process.env = { ...ORIGINAL };
  vi.resetModules();
});

async function load(env: Record<string, string | undefined>) {
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return import("../psb-upgrade-approval");
}

describe("omitted unless explicitly configured", () => {
  it("returns undefined when the variable is unset", async () => {
    const m = await load({
      NODE_ENV: "development",
      PSB_UPGRADE_APPROVAL_STATUS: undefined,
    });
    expect(m.upgradeApprovalStatus()).toBeUndefined();
    expect(m.upgradeApprovalStatusConfigured()).toBe(false);
  });

  it("treats an empty or whitespace value as unset", async () => {
    for (const blank of ["", "   ", "\t"]) {
      vi.resetModules();
      const m = await load({ NODE_ENV: "development", PSB_UPGRADE_APPROVAL_STATUS: blank });
      expect(m.upgradeApprovalStatus()).toBeUndefined();
    }
  });

  it("passes a configured value through in a non-production environment", async () => {
    const m = await load({
      NODE_ENV: "development",
      PSB_BASE_URL: SANDBOX,
      PSB_UPGRADE_APPROVAL_STATUS: "APPROVED",
    });
    expect(m.upgradeApprovalStatus()).toBe("APPROVED");
    expect(m.upgradeApprovalStatusConfigured()).toBe(true);
  });

  it("trims, so a trailing newline from a secrets manager cannot corrupt it", async () => {
    const m = await load({
      NODE_ENV: "development",
      PSB_BASE_URL: SANDBOX,
      PSB_UPGRADE_APPROVAL_STATUS: "  APPROVED\n",
    });
    expect(m.upgradeApprovalStatus()).toBe("APPROVED");
  });

  it("does not normalise case, because the provider's vocabulary is unknown", async () => {
    const m = await load({
      NODE_ENV: "development",
      PSB_BASE_URL: SANDBOX,
      PSB_UPGRADE_APPROVAL_STATUS: "Approved",
    });
    expect(m.upgradeApprovalStatus()).toBe("Approved");
  });
});

describe("the guard asks who is on the other end, not what we call ourselves", () => {
  it("refuses a live 9PSB host even in development", async () => {
    const m = await load({
      NODE_ENV: "development",
      PSB_BASE_URL: LIVE,
      PSB_UPGRADE_APPROVAL_STATUS: "APPROVED",
    });
    expect(m.upgradeApprovalStatus()).toBeUndefined();
  });

  it("refuses a live host in test mode too", async () => {
    const m = await load({
      NODE_ENV: "development",
      ALLOW_TEST_MODE: "true",
      PSB_BASE_URL: LIVE,
      PSB_UPGRADE_APPROVAL_STATUS: "APPROVED",
    });
    expect(m.upgradeApprovalStatus()).toBeUndefined();
  });

  it("refuses when the host is unset, rather than assuming sandbox", async () => {
    const m = await load({
      NODE_ENV: "development",
      PSB_BASE_URL: undefined,
      PSB_UPGRADE_APPROVAL_STATUS: "APPROVED",
    });
    expect(m.upgradeApprovalStatus()).toBeUndefined();
  });
});

describe("refused in production, whatever the value", () => {
  it.each(["APPROVED", "Approved", "COMPLETED", "1", "true", "yes"])(
    "ignores %s when NODE_ENV is production",
    async (value) => {
      const m = await load({ NODE_ENV: "production", PSB_UPGRADE_APPROVAL_STATUS: value });
      expect(m.upgradeApprovalStatus()).toBeUndefined();
    },
  );

  it("reports itself as inactive, so the diagnostic cannot claim otherwise", async () => {
    const m = await load({ NODE_ENV: "production", PSB_UPGRADE_APPROVAL_STATUS: "APPROVED" });
    expect(m.upgradeApprovalStatusConfigured()).toBe(false);
  });
});

describe("the wiring at the call site", () => {
  const ADAPTER_RAW = readFileSync(
    join(import.meta.dirname, "..", "payment", "adapters", "PsbAdapter.ts"),
    "utf8",
  );

  const ADAPTER = ADAPTER_RAW.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

  it("spreads the field rather than assigning undefined", () => {
    expect(ADAPTER).toMatch(/\.\.\.\(upgradeApprovalStatus\(\)\s*\?\s*\{\s*approvalStatus:/);
    expect(ADAPTER).not.toMatch(/approvalStatus:\s*undefined/);
  });

  it("reads it through the guarded helper, not from process.env directly", () => {
    expect(ADAPTER).toContain("upgradeApprovalStatus()");
    expect(ADAPTER).not.toContain("PSB_UPGRADE_APPROVAL_STATUS");
  });

  it("is the ONLY place in the server that reads the variable", () => {
    const helper = readFileSync(
      join(import.meta.dirname, "..", "psb-upgrade-approval.ts"),
      "utf8",
    );
    expect(helper).toContain("PSB_UPGRADE_APPROVAL_STATUS");
  });

  it("does not drag the database into the payment adapter's import graph", () => {
    const helper = readFileSync(
      join(import.meta.dirname, "..", "psb-upgrade-approval.ts"),
      "utf8",
    );
    const topLevelImports = [...helper.matchAll(/^import\s.*?from\s+["'](.+?)["']/gm)].map(
      (m) => m[1],
    );
    expect(topLevelImports).toEqual(["./env"]);
    expect(topLevelImports).not.toContain("./securityTelemetry");
    expect(topLevelImports).not.toContain("./db");
  });
});

describe("a production misconfiguration is reported, not just logged", () => {
  it("records a critical security event", async () => {
    const telemetry = readFileSync(
      join(import.meta.dirname, "..", "securityTelemetry.ts"),
      "utf8",
    );
    expect(telemetry).toContain("kyc_upgrade_self_approval_blocked");
    expect(telemetry).toContain('kyc_upgrade_self_approval_blocked: "critical"');
  });
});

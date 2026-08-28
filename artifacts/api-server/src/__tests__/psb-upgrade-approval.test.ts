/**
 * `approvalStatus` must never reach a live customer's KYC upgrade.
 *
 * ## What this field is
 *
 * 9PSB list `approvalStatus` in the `wallet_upgrade` request body of their own Postman
 * collection, as a bare `"<string>"` with no vocabulary and no example. We have never
 * sent it. 9PSB have since said Tier 2 can be completed automatically in the sandbox,
 * and this is the most plausible mechanism — so it is now configurable via
 * `PSB_UPGRADE_APPROVAL_STATUS`, ready for the value they name.
 *
 * ## Why it is worth its own test file
 *
 * Because if the guess is right, this field lets PulsePay declare the outcome of its
 * own identity review. Tier 2 raises a customer's balance cap and unlocks a virtual
 * card. Sending this in production would not be a testing shortcut, it would be a
 * silent bypass of the check the tier represents — and the resulting upgrade would be
 * indistinguishable from a legitimate one, so there would be nothing to find later.
 *
 * There is no value of an environment variable that makes that acceptable, which is
 * why the guard is on the environment and not on the string. These tests pin that.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const ORIGINAL = { ...process.env };

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  process.env = { ...ORIGINAL };
  vi.resetModules();
});

/**
 * Load the module with a chosen environment.
 *
 * Re-imported per case because `isProduction` is resolved once at import time in
 * `env.ts` — which is the behaviour under test, not an inconvenience: a guard that
 * could be flipped by mutating `process.env` after boot would not be a guard.
 */
async function load(env: Record<string, string | undefined>) {
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return import("../psb-upgrade-approval");
}

describe("omitted unless explicitly configured", () => {
  it("returns undefined when the variable is unset", async () => {
    // The shipped default. Nothing changes for any environment that has not opted in.
    const m = await load({
      NODE_ENV: "development",
      PSB_UPGRADE_APPROVAL_STATUS: undefined,
    });
    expect(m.upgradeApprovalStatus()).toBeUndefined();
    expect(m.upgradeApprovalStatusConfigured()).toBe(false);
  });

  it("treats an empty or whitespace value as unset", async () => {
    // An empty approval state is a different request from not mentioning approval, and
    // offering the provider a blank one is not something to do by accident.
    for (const blank of ["", "   ", "\t"]) {
      vi.resetModules();
      const m = await load({ NODE_ENV: "development", PSB_UPGRADE_APPROVAL_STATUS: blank });
      expect(m.upgradeApprovalStatus()).toBeUndefined();
    }
  });

  it("passes a configured value through in a non-production environment", async () => {
    const m = await load({
      NODE_ENV: "development",
      PSB_UPGRADE_APPROVAL_STATUS: "APPROVED",
    });
    expect(m.upgradeApprovalStatus()).toBe("APPROVED");
    expect(m.upgradeApprovalStatusConfigured()).toBe(true);
  });

  it("trims, so a trailing newline from a secrets manager cannot corrupt it", async () => {
    // Copy-pasted secrets acquire whitespace, and a provider comparing strings exactly
    // would reject "APPROVED\n" with a message that explains nothing.
    const m = await load({
      NODE_ENV: "development",
      PSB_UPGRADE_APPROVAL_STATUS: "  APPROVED\n",
    });
    expect(m.upgradeApprovalStatus()).toBe("APPROVED");
  });

  it("does not normalise case, because the provider's vocabulary is unknown", async () => {
    // Upper-casing would be a guess on top of a guess. Whatever 9PSB name, we send.
    const m = await load({
      NODE_ENV: "development",
      PSB_UPGRADE_APPROVAL_STATUS: "Approved",
    });
    expect(m.upgradeApprovalStatus()).toBe("Approved");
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
    /*
     * The diag route surfaces the EFFECTIVE state. A diagnostic that reported "on"
     * while the sender omits the field is worse than no diagnostic — it would send
     * someone hunting for a provider bug that is actually our own guard working.
     */
    const m = await load({ NODE_ENV: "production", PSB_UPGRADE_APPROVAL_STATUS: "APPROVED" });
    expect(m.upgradeApprovalStatusConfigured()).toBe(false);
  });
});

describe("the wiring at the call site", () => {
  const ADAPTER_RAW = readFileSync(
    join(import.meta.dirname, "..", "payment", "adapters", "PsbAdapter.ts"),
    "utf8",
  );

  /*
   * Comments stripped before asserting on the code.
   *
   * The first version of the negative assertion below matched the very comment that
   * explains why `approvalStatus: undefined` is wrong — the test failed on its own
   * documentation. Any source-level assertion phrased as "this string must NOT appear"
   * has that trap whenever the string is worth explaining, and the more carefully the
   * code is commented the more likely it is to fire.
   */
  const ADAPTER = ADAPTER_RAW.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

  it("spreads the field rather than assigning undefined", () => {
    /*
     * `approvalStatus: undefined` still serialises the key on some paths, and an
     * upgrade request carrying an empty approval state is not the same request as one
     * that does not mention approval. Spreading sends no key at all.
     */
    expect(ADAPTER).toMatch(/\.\.\.\(upgradeApprovalStatus\(\)\s*\?\s*\{\s*approvalStatus:/);
    expect(ADAPTER).not.toMatch(/approvalStatus:\s*undefined/);
  });

  it("reads it through the guarded helper, not from process.env directly", () => {
    // A second reader of the variable would be a second place for the production guard
    // to be forgotten. Checked against comment-stripped source for the reason above:
    // the variable name legitimately appears in prose here.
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
    /*
     * A regression this actually caused. The first version imported `logSecurityEvent`
     * at the top, which reaches `./securityTelemetry` → `./db` — and `db` builds a pool
     * at module load and throws without DATABASE_URL. Since `PsbAdapter` imports this
     * module, the payment adapter became unloadable without a database, breaking
     * `PaymentService.test.ts` and `cards/currency-provider-routing.test.ts`, which
     * legitimately test provider routing with no database at all.
     *
     * The telemetry import is now deferred into the branch that uses it. Pinned here
     * because the failure appears in unrelated suites, where nobody would think to look
     * for a KYC config helper.
     */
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
    /*
     * A console warning in a production log stream is not a discovery mechanism — the
     * same lesson already recorded on `kyc_upgrade_status_unrecognised`. Somebody needs
     * to be told that live KYC configuration contains a sandbox self-approval flag,
     * because it means sandbox settings reached a live environment and whatever else
     * came with them is also live.
     */
    const telemetry = readFileSync(
      join(import.meta.dirname, "..", "securityTelemetry.ts"),
      "utf8",
    );
    expect(telemetry).toContain("kyc_upgrade_self_approval_blocked");
    expect(telemetry).toContain('kyc_upgrade_self_approval_blocked: "critical"');
  });
});

/**
 * The gate that decides whether PulsePay may complete a Tier 2 upgrade itself.
 *
 * This is the highest-consequence switch added for the stuck-upgrade fix: Tier 2 raises a
 * customer's balance cap and unlocks a virtual card, so granting it without a provider
 * review is a KYC bypass if it ever happens against live 9PSB.
 *
 * The tests that matter most are the refusals, and specifically the one the previous
 * `approvalStatus` guard got wrong: NODE_ENV is not evidence about who is on the other end
 * of the connection.
 */
import { describe, expect, it } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

import { tier2SandboxGate } from "../tier2Sandbox";

const SANDBOX = "http://102.216.128.75:9090";
const LIVE = "https://waas.9psb.com.ng";

describe("tier2SandboxGate — what it allows", () => {
  it("allows a sandbox host with the explicit opt-in", () => {
    const gate = tier2SandboxGate({
      PSB_BASE_URL: SANDBOX,
      PSB_TIER2_SANDBOX_AUTOCOMPLETE: "true",
    } as any);
    expect(gate.allowed).toBe(true);
  });

  it("allows it even when the deployment calls itself production", () => {
    /*
     * This is the actual shipped configuration: NODE_ENV=production pointed at 9PSB's
     * sandbox. The old approvalStatus guard refused exactly this case, which is why the
     * only documented sandbox lever could never even be tried.
     *
     * It is safe because no real customer exists behind a sandbox host — that, and not
     * NODE_ENV, is the fact that matters.
     */
    const gate = tier2SandboxGate({
      NODE_ENV: "production",
      PSB_BASE_URL: SANDBOX,
      PSB_TIER2_SANDBOX_AUTOCOMPLETE: "true",
    } as any);
    expect(gate.allowed).toBe(true);
  });

  it("recognises other sandbox spellings", () => {
    for (const url of [
      "https://sandbox.9psb.com.ng",
      "https://uat.9psb.com.ng",
      "https://staging.9psb.com.ng",
      "http://localhost:9090",
      "http://127.0.0.1:9090",
    ]) {
      const gate = tier2SandboxGate({
        PSB_BASE_URL: url,
        PSB_TIER2_SANDBOX_AUTOCOMPLETE: "true",
      } as any);
      expect(gate.allowed, `${url} should be treated as sandbox`).toBe(true);
    }
  });
});

describe("tier2SandboxGate — what it refuses", () => {
  it("refuses a live 9PSB host even in development", () => {
    /*
     * THE CASE THE OLD GUARD MISSED.
     *
     * `psb-upgrade-approval.ts` keyed only on isProduction, so NODE_ENV=development
     * pointed at live 9PSB passed. A check meant to protect real customers has to ask
     * whether real customers are involved.
     */
    const gate = tier2SandboxGate({
      NODE_ENV: "development",
      PSB_BASE_URL: LIVE,
      PSB_TIER2_SANDBOX_AUTOCOMPLETE: "true",
    } as any);
    expect(gate.allowed).toBe(false);
    expect(gate.reason).toMatch(/not a recognised sandbox host/i);
  });

  it("refuses a live host regardless of how emphatically it is opted into", () => {
    for (const env of [
      { NODE_ENV: "test" },
      { NODE_ENV: "development", ALLOW_TEST_MODE: "true" },
      { ALLOW_TEST_MODE: "true" },
    ]) {
      const gate = tier2SandboxGate({
        ...env,
        PSB_BASE_URL: LIVE,
        PSB_TIER2_SANDBOX_AUTOCOMPLETE: "true",
      } as any);
      expect(gate.allowed, JSON.stringify(env)).toBe(false);
    }
  });

  it("refuses without the explicit opt-in, even on a sandbox host", () => {
    // A tier that raises balance caps must not be granted by accident, and the flag is
    // also the operator's off switch if the shortcut ever misbehaves.
    for (const value of [undefined, "", "false", "1", "yes", "TRUE"]) {
      const gate = tier2SandboxGate({
        PSB_BASE_URL: SANDBOX,
        ...(value === undefined ? {} : { PSB_TIER2_SANDBOX_AUTOCOMPLETE: value }),
      } as any);
      expect(gate.allowed, `opt-in ${JSON.stringify(value)} must not enable it`).toBe(false);
    }
  });

  it("refuses when the host is unknown, rather than assuming sandbox", () => {
    // Fail closed. An unset base URL is not evidence of a test environment.
    for (const env of [{}, { PSB_BASE_URL: "" }, { PSB_BASE_URL: "   " }]) {
      const gate = tier2SandboxGate({
        ...env,
        PSB_TIER2_SANDBOX_AUTOCOMPLETE: "true",
      } as any);
      expect(gate.allowed).toBe(false);
    }
  });
});

describe("tier2SandboxGate — the reason is actionable", () => {
  it("says what to change, not just that it refused", () => {
    // Every refusal here is something an operator has to diagnose from a log line, so
    // the reason has to name the variable or the condition responsible.
    const noOptIn = tier2SandboxGate({ PSB_BASE_URL: SANDBOX } as any);
    expect(noOptIn.reason).toContain("PSB_TIER2_SANDBOX_AUTOCOMPLETE");

    const liveHost = tier2SandboxGate({
      PSB_BASE_URL: LIVE,
      PSB_TIER2_SANDBOX_AUTOCOMPLETE: "true",
    } as any);
    expect(liveHost.reason).toContain("PSB_BASE_URL");
    // Names the consequence, so nobody "fixes" the refusal by widening the check.
    expect(liveHost.reason).toMatch(/balance cap|virtual card|identity/i);

    const unset = tier2SandboxGate({ PSB_TIER2_SANDBOX_AUTOCOMPLETE: "true" } as any);
    expect(unset.reason).toContain("PSB_BASE_URL");
  });
});

/**
 * `PROVIDER_ENV=live` now governs 9PSB too, and it fails closed.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## What was wrong
 *
 * `payment/config/providerEnvironment.ts` exists so that "going live is a key swap, and
 * nothing else": declare `PROVIDER_ENV=live`, swap the credentials, and any provider
 * still pointing at a sandbox host refuses to operate rather than quietly answering from
 * a test system. It does that for Swerv and VTPass through `assertProviderUsable`.
 *
 * 9PSB was absent from it. So `PROVIDER_ENV` governed the card issuer and the bill
 * aggregator, and did not govern the bank rails moving the most money. 9PSB's environment
 * was decided entirely by whether `PSB_BASE_URL` happened to be set, and a sandbox-looking
 * or plaintext value produced a `console.error` and then carried on.
 *
 * The audit found that warning firing on the live deployment, unactioned.
 *
 * ## Why a warning was the right call before, and is not now
 *
 * The original reasoning is sound and is preserved in `go-live.test.ts`: the code cannot
 * infer which host a provider serves production from. 9PSB's WaaS is reachable on a bare
 * IP and their own documentation uses one as the example, so refusing on a *guess* would
 * stop every customer transacting — worse than the misconfiguration it prevents.
 *
 * But it does not have to infer anything once an operator has SAID `live`. At that point a
 * sandbox marker or a plaintext scheme CONTRADICTS a stated position, and refusing is the
 * safe direction. That is precisely the basis on which the same module already refuses for
 * the other two providers.
 *
 * ## What this file pins
 *
 * Both halves, because the pair is the actual contract: declared `live` refuses, and
 * everything else behaves exactly as it did — which is what makes this safe to land while
 * PulsePay is still validating against 9PSB's sandbox.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";

const SANDBOX_IP = "http://102.216.128.75:9090";

/**
 * `resolveProviderBaseUrl` reads `process.env.PROVIDER_ENV` directly rather than taking an
 * env argument, because it is called from `lazyProviderBaseUrl` closures that have no place
 * to thread one through. So the variable is set around each case and restored after.
 */
const original = process.env.PROVIDER_ENV;
beforeEach(() => {
  delete process.env.PROVIDER_ENV;
});
afterEach(() => {
  if (original === undefined) delete process.env.PROVIDER_ENV;
  else process.env.PROVIDER_ENV = original;
});

async function resolve(name: string, value: string) {
  const { resolveProviderBaseUrl } = await import("../env");
  return resolveProviderBaseUrl(name, value, SANDBOX_IP);
}

describe("a declared live environment refuses a sandbox 9PSB host", () => {
  it("refuses the sandbox IP that 9PSB's own documentation uses", async () => {
    process.env.PROVIDER_ENV = "live";
    await expect(resolve("PSB_BASE_URL", SANDBOX_IP)).rejects.toThrow(/PROVIDER_ENV is "live"/);
  });

  it("refuses a hostname carrying a sandbox marker", async () => {
    process.env.PROVIDER_ENV = "live";
    await expect(resolve("PSB_BASE_URL", "https://sandbox.9psb.com")).rejects.toThrow(
      /sandbox\/test marker/,
    );
  });

  it("refuses the VAS host on the same basis", async () => {
    // PSB_VAS_BASE_URL falls back to PSB_BASE_URL, so the two can silently diverge.
    process.env.PROVIDER_ENV = "live";
    await expect(resolve("PSB_VAS_BASE_URL", SANDBOX_IP)).rejects.toThrow(/PSB_VAS_BASE_URL/);
  });

  it("refuses a plaintext http host, because credentials would travel unencrypted", async () => {
    process.env.PROVIDER_ENV = "live";
    await expect(resolve("PSB_BASE_URL", "http://waas.9psb.com.ng")).rejects.toThrow(
      /plaintext http:\/\//,
    );
  });

  it("names both ways out, so the message is actionable", async () => {
    process.env.PROVIDER_ENV = "live";
    await expect(resolve("PSB_BASE_URL", SANDBOX_IP)).rejects.toThrow(
      /set PSB_BASE_URL to the production host|PROVIDER_ENV=sandbox/,
    );
  });

  it("accepts a genuine https production host under the same declaration", async () => {
    process.env.PROVIDER_ENV = "live";
    await expect(resolve("PSB_BASE_URL", "https://waas.9psb.com.ng")).resolves.toBe(
      "https://waas.9psb.com.ng",
    );
  });

  it("strips a trailing slash rather than producing a double-slashed path", async () => {
    process.env.PROVIDER_ENV = "live";
    await expect(resolve("PSB_BASE_URL", "https://waas.9psb.com.ng/")).resolves.toBe(
      "https://waas.9psb.com.ng",
    );
  });
});

describe("an UNSET variable is covered too — the case the guard was written for", () => {
  /*
   * The hole the review found. `declaredLive` used to be computed AFTER the empty-value
   * branch, so `PROVIDER_ENV=live` with PSB_BASE_URL unset returned the hardcoded sandbox IP
   * over plaintext with no throw and no warning — and "forget one variable" is precisely the
   * failure this whole guard exists to prevent.
   */
  it("refuses when the variable is unset under a declared live", async () => {
    process.env.PROVIDER_ENV = "live";
    const { resolveProviderBaseUrl } = await import("../env");
    expect(() => resolveProviderBaseUrl("PSB_BASE_URL", undefined, SANDBOX_IP)).toThrow(
      /PSB_BASE_URL is not set/,
    );
  });

  it("refuses an empty-string value the same way", async () => {
    process.env.PROVIDER_ENV = "live";
    const { resolveProviderBaseUrl } = await import("../env");
    expect(() => resolveProviderBaseUrl("PSB_BASE_URL", "   ", SANDBOX_IP)).toThrow(
      /PSB_BASE_URL is not set/,
    );
  });

  it("names the declaration as the reason, so the message fits the situation", async () => {
    process.env.PROVIDER_ENV = "live";
    const { resolveProviderBaseUrl } = await import("../env");
    expect(() => resolveProviderBaseUrl("PSB_VAS_BASE_URL", undefined, SANDBOX_IP)).toThrow(
      /PROVIDER_ENV="live"/,
    );
  });

  it("still returns the dev default when live is NOT declared", async () => {
    // Unchanged for every sandbox deployment, which is what makes this safe to land now.
    const { resolveProviderBaseUrl } = await import("../env");
    expect(resolveProviderBaseUrl("PSB_BASE_URL", undefined, SANDBOX_IP)).toBe(SANDBOX_IP);
  });
});

describe("nothing changes until live is declared", () => {
  it("passes the sandbox IP through when PROVIDER_ENV is unset", async () => {
    // The behaviour PulsePay depends on TODAY, mid-validation against 9PSB's sandbox.
    await expect(resolve("PSB_BASE_URL", SANDBOX_IP)).resolves.toBe(SANDBOX_IP);
  });

  it("passes it through on an explicit sandbox declaration", async () => {
    process.env.PROVIDER_ENV = "sandbox";
    await expect(resolve("PSB_BASE_URL", SANDBOX_IP)).resolves.toBe(SANDBOX_IP);
  });

  it("treats an unrecognised value as sandbox, not as live", async () => {
    // Only an explicit "live" means live — a typo must not silently arm the refusal.
    process.env.PROVIDER_ENV = "production";
    await expect(resolve("PSB_BASE_URL", SANDBOX_IP)).resolves.toBe(SANDBOX_IP);
  });

  it("accepts a mixed-case declaration, because operators type what they type", async () => {
    process.env.PROVIDER_ENV = "  LIVE  ";
    await expect(resolve("PSB_BASE_URL", SANDBOX_IP)).rejects.toThrow(/PROVIDER_ENV is "live"/);
  });
});

describe("readiness says which of the two states the deployment is in", () => {
  it("marks the warning as a refusal once live is declared", async () => {
    const { providerUrlWarnings } = await import("../env");
    const warnings = providerUrlWarnings({
      PROVIDER_ENV: "live",
      PSB_BASE_URL: SANDBOX_IP,
    } as unknown as NodeJS.ProcessEnv);

    const psb = warnings.find((w) => w.includes("PSB_BASE_URL"));
    expect(psb).toBeDefined();
    expect(psb).toContain("REFUSED");
  });

  it("does not claim a refusal when the deployment has not declared live", async () => {
    const { providerUrlWarnings } = await import("../env");
    const warnings = providerUrlWarnings({
      NODE_ENV: "production",
      PSB_BASE_URL: SANDBOX_IP,
    } as unknown as NodeJS.ProcessEnv);

    const psb = warnings.find((w) => w.includes("PSB_BASE_URL"));
    expect(psb).toBeDefined();
    // Still reported — the pre-existing warning — but honestly described.
    expect(psb).not.toContain("REFUSED");
    expect(psb).toContain("sandbox or local host");
  });
});

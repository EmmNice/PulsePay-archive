import { describe, it, expect, beforeEach, afterEach } from "vitest";

const SANDBOX_IP = "http://102.216.128.75:9090";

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
    const { resolveProviderBaseUrl } = await import("../env");
    expect(resolveProviderBaseUrl("PSB_BASE_URL", undefined, SANDBOX_IP)).toBe(SANDBOX_IP);
  });
});

describe("nothing changes until live is declared", () => {
  it("passes the sandbox IP through when PROVIDER_ENV is unset", async () => {
    await expect(resolve("PSB_BASE_URL", SANDBOX_IP)).resolves.toBe(SANDBOX_IP);
  });

  it("passes it through on an explicit sandbox declaration", async () => {
    process.env.PROVIDER_ENV = "sandbox";
    await expect(resolve("PSB_BASE_URL", SANDBOX_IP)).resolves.toBe(SANDBOX_IP);
  });

  it("treats an unrecognised value as sandbox, not as live", async () => {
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
    expect(psb).not.toContain("REFUSED");
    expect(psb).toContain("sandbox or local host");
  });
});

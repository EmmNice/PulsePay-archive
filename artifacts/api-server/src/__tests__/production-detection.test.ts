import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

// ECS sets one of these in every task; nothing else does.
const PLATFORM_VARS = ["ECS_CONTAINER_METADATA_URI_V4", "ECS_CONTAINER_METADATA_URI"];

const ORIGINAL = { ...process.env };

beforeEach(() => {
  for (const v of [...PLATFORM_VARS, "NODE_ENV"]) delete process.env[v];
});

afterEach(() => {
  process.env = { ...ORIGINAL };
});

async function loadEnv(over: Record<string, string | undefined>) {
  for (const [k, v] of Object.entries(over)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  vi.resetModules();
  const mod = await import("../env.js");
  return mod as unknown as {
    isProduction: boolean;
    productionInferredFromPlatform: boolean;
    NODE_ENV: string;
  };
}

describe("what counts as production", () => {
  it("an explicit NODE_ENV=production, as before", async () => {
    const env = await loadEnv({ NODE_ENV: "production" });
    expect(env.isProduction).toBe(true);
    expect(env.productionInferredFromPlatform).toBe(false);
  });

  it("a trailing space, which is the bug this file was written for", async () => {
    const env = await loadEnv({ NODE_ENV: "production " });
    expect(env.isProduction).toBe(true);
  });

  it("a MISSING NODE_ENV on a hosted deployment — the case that was open", async () => {
    for (const marker of PLATFORM_VARS) {
      const env = await loadEnv({ NODE_ENV: undefined, [marker]: "some-value" });
      expect(env.isProduction, `not detected via ${marker}`).toBe(true);
      expect(env.productionInferredFromPlatform, marker).toBe(true);
      delete process.env[marker];
    }
  });

  it("an empty NODE_ENV on a hosted deployment", async () => {
    const env = await loadEnv({ NODE_ENV: "", ECS_CONTAINER_METADATA_URI_V4: "http://169.254.170.2/v4/t" });
    expect(env.isProduction).toBe(true);
  });
});

describe("what does not count as production", () => {
  it("a laptop with nothing set", async () => {
    const env = await loadEnv({ NODE_ENV: undefined });
    expect(env.isProduction).toBe(false);
  });

  it("an explicit development, even on a hosted deployment", async () => {
    const env = await loadEnv({ NODE_ENV: "development", ECS_CONTAINER_METADATA_URI_V4: "http://169.254.170.2/v4/t" });
    expect(env.isProduction).toBe(false);
    expect(env.productionInferredFromPlatform).toBe(false);
  });

  it("an explicit test, even on a hosted deployment", async () => {
    const env = await loadEnv({ NODE_ENV: "test", ECS_CONTAINER_METADATA_URI: "http://169.254.170.2/v3/t" });
    expect(env.isProduction).toBe(false);
  });

  it("a development value with a stray space", async () => {
    const env = await loadEnv({ NODE_ENV: " development ", ECS_CONTAINER_METADATA_URI_V4: "http://169.254.170.2/v4/t" });
    expect(env.isProduction).toBe(false);
  });
});

describe("the inference is announced, not silent", () => {
  it("boot warns when production was inferred rather than configured", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const app = fs.readFileSync(path.resolve(__dirname, "..", "app.ts"), "utf8");
    expect(app).toContain("productionInferredFromPlatform");
    expect(app).toContain("Set NODE_ENV=production anyway");
  });
});

describe("the divergent second daily-spend implementation is gone", () => {
  it("storage no longer exposes getDailySpending", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const storage = fs.readFileSync(path.resolve(__dirname, "..", "storage.ts"), "utf8");
    expect(storage).not.toContain("getDailySpending");
  });
});

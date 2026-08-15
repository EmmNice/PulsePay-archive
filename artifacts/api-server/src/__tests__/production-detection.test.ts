/**
 * Production must be detected when NODE_ENV is MISSING, not only when it is wrong.
 *
 * env.ts was written for the trailing-space bug: NODE_ENV was literally
 * `"production "`, which silently left cookies non-Secure and SameSite=Lax on a
 * live deployment. Trimming fixed that instance.
 *
 * It did not fix the other half of the same class. Railway does not set NODE_ENV
 * automatically — it has to be added by hand — so until somebody does,
 * `NODE_ENV === "production"` is false on a deployment serving real customers and
 * everything keyed off it falls to the development branch:
 *
 *   - session cookies get `secure: false` and `SameSite=Lax`, so a real customer's
 *     session cookie is transmissible over plaintext and the cross-origin admin
 *     portal breaks;
 *   - HSTS is not sent;
 *   - the CSP ships 'unsafe-inline' and 'unsafe-eval'.
 *
 * `resolveSessionSecret()` would not catch it either: a valid SESSION_SECRET can be
 * configured while NODE_ENV is not.
 *
 * Production is now also inferred from the platform's own markers, unless the
 * operator has explicitly said development or test. A laptop is unaffected, because
 * none of those markers exist there.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const RAILWAY_VARS = [
  "RAILWAY_ENVIRONMENT",
  "RAILWAY_PROJECT_ID",
  "RAILWAY_SERVICE_ID",
  "RAILWAY_ENVIRONMENT_NAME",
];

const ORIGINAL = { ...process.env };

beforeEach(() => {
  for (const v of [...RAILWAY_VARS, "NODE_ENV"]) delete process.env[v];
});

afterEach(() => {
  process.env = { ...ORIGINAL };
});

/**
 * env.ts reads process.env at module load, which is deliberate — the value cannot
 * change under a running process — so each case needs the module evaluated afresh.
 */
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
    for (const marker of RAILWAY_VARS) {
      const env = await loadEnv({ NODE_ENV: undefined, [marker]: "some-value" });
      expect(env.isProduction, `not detected via ${marker}`).toBe(true);
      expect(env.productionInferredFromPlatform, marker).toBe(true);
      delete process.env[marker];
    }
  });

  it("an empty NODE_ENV on a hosted deployment", async () => {
    const env = await loadEnv({ NODE_ENV: "", RAILWAY_PROJECT_ID: "p1" });
    expect(env.isProduction).toBe(true);
  });
});

describe("what does not count as production", () => {
  it("a laptop with nothing set", async () => {
    const env = await loadEnv({ NODE_ENV: undefined });
    expect(env.isProduction).toBe(false);
  });

  it("an explicit development, even on a hosted deployment", async () => {
    // The operator's stated intent wins. Otherwise a staging box could not be run
    // in development mode at all.
    const env = await loadEnv({ NODE_ENV: "development", RAILWAY_PROJECT_ID: "p1" });
    expect(env.isProduction).toBe(false);
    expect(env.productionInferredFromPlatform).toBe(false);
  });

  it("an explicit test, even on a hosted deployment", async () => {
    const env = await loadEnv({ NODE_ENV: "test", RAILWAY_ENVIRONMENT: "ci" });
    expect(env.isProduction).toBe(false);
  });

  it("a development value with a stray space", async () => {
    const env = await loadEnv({ NODE_ENV: " development ", RAILWAY_PROJECT_ID: "p1" });
    expect(env.isProduction).toBe(false);
  });
});

describe("the inference is announced, not silent", () => {
  it("boot warns when production was inferred rather than configured", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const app = fs.readFileSync(path.resolve(__dirname, "..", "app.ts"), "utf8");
    expect(app).toContain("productionInferredFromPlatform");
    // And it still asks for the variable, because dependencies read
    // process.env.NODE_ENV directly and cannot be handed our computed value.
    expect(app).toContain("Set NODE_ENV=production anyway");
  });
});

describe("the divergent second daily-spend implementation is gone", () => {
  it("storage no longer exposes getDailySpending", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const storage = fs.readFileSync(path.resolve(__dirname, "..", "storage.ts"), "utf8");
    /*
     * It had no callers and disagreed with the real one on three counts: calendar
     * day instead of a rolling 24 hours, and no exclusion of the `transfer_in` leg
     * or the platform-fee types. Anyone who found it and used it would have
     * double-counted every internal transfer and charged our own fees against the
     * customer's allowance. limits.ts/sumDailySpend is the single implementation.
     */
    expect(storage).not.toContain("getDailySpending");
  });
});

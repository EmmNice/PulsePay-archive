import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const queries: { sql: string; params: unknown[] }[] = [];
let nextRows: any[] = [];
let failNext = false;

vi.mock("../db.js", () => ({
  pool: {
    query: async (sql: string, params?: unknown[]) => {
      queries.push({ sql, params: params ?? [] });
      if (failNext) throw new Error("connection refused");
      return { rows: nextRows };
    },
  },
}));

const { sharedRateLimitStore, PostgresRateLimitStore } = await import("../rateLimitStore.js");

beforeEach(() => {
  queries.length = 0;
  nextRows = [];
  failNext = false;
});

afterEach(() => {
  vi.restoreAllMocks();
});

function storeFor(prefix = "auth", windowMs = 900_000) {
  const store = sharedRateLimitStore(prefix);
  store.init({ windowMs } as any);
  return store;
}

describe("the shared store declares itself shared", () => {
  it("reports localKeys: false", () => {
    expect(storeFor().localKeys).toBe(false);
  });

  it("namespaces keys, so two limiters cannot pool their counters", async () => {
    nextRows = [{ hits: 1, reset_at: new Date() }];
    const auth = storeFor("auth");
    await auth.increment("1.2.3.4");
    const support = storeFor("public-support");
    await support.increment("1.2.3.4");

    const keys = queries
      .filter((q) => q.sql.includes("INSERT INTO"))
      .map((q) => q.params[0]);
    expect(keys).toContain("auth:1.2.3.4");
    expect(keys).toContain("public-support:1.2.3.4");
    expect(new Set(keys).size).toBe(2);
  });
});

describe("counting", () => {
  it("increments and starts a window in ONE atomic statement", async () => {
    nextRows = [{ hits: 3, reset_at: new Date(Date.now() + 60_000) }];
    const store = storeFor();
    const result = await store.increment("1.2.3.4");

    expect(result.totalHits).toBe(3);

    const insert = queries.find((q) => q.sql.includes("INSERT INTO"))!;
    expect(insert.sql).toContain("ON CONFLICT (key) DO UPDATE");
    expect(insert.sql).toContain("RETURNING hits, reset_at");
    expect(queries.filter((q) => q.sql.includes("INSERT INTO")).length).toBe(1);
  });

  it("reuses an expired row rather than needing a separate delete", async () => {
    nextRows = [{ hits: 1, reset_at: new Date(Date.now() + 60_000) }];
    const store = storeFor();
    await store.increment("1.2.3.4");
    const insert = queries.find((q) => q.sql.includes("INSERT INTO"))!;
    expect(insert.sql).toContain("CASE WHEN");
    expect(insert.sql).toContain("reset_at < now()");
  });

  it("returns the STORED reset time, so instances agree on the window", async () => {
    const agreed = new Date(Date.now() + 123_456);
    nextRows = [{ hits: 2, reset_at: agreed }];
    const store = storeFor();
    const result = await store.increment("1.2.3.4");
    expect(result.resetTime?.getTime()).toBe(agreed.getTime());
  });

  it("passes the window from the middleware options, not a hardcoded default", async () => {
    nextRows = [{ hits: 1, reset_at: new Date() }];
    const store = storeFor("admin-auth", 900_000);
    await store.increment("1.2.3.4");
    const insert = queries.find((q) => q.sql.includes("INSERT INTO"))!;
    expect(insert.params[1]).toBe("900000");
  });
});

describe("failure mode", () => {
  it("fails OPEN when the database is unreachable", async () => {
    const store = storeFor();
    failNext = true;
    const result = await store.increment("1.2.3.4");
    expect(result.totalHits).toBe(1);
    expect(result.resetTime).toBeInstanceOf(Date);
  });

  it("does not throw from decrement or resetKey when the store is down", async () => {
    const store = storeFor();
    failNext = true;
    await expect(store.decrement("1.2.3.4")).resolves.toBeUndefined();
    await expect(store.resetKey("1.2.3.4")).resolves.toBeUndefined();
  });

  it("reports no info from get() when the store is down, rather than a zero count", async () => {
    const store = storeFor();
    failNext = true;
    await expect(store.get("1.2.3.4")).resolves.toBeUndefined();
  });
});

describe("every limiter uses it", () => {
  it("is wired into all nine limiters", () => {
    const fs = require("fs") as typeof import("fs");
    const path = require("path") as typeof import("path");
    const src = fs.readFileSync(path.resolve(__dirname, "../security.ts"), "utf8");

    for (const name of [
      "generalApiLimiter",
      "financialLimiter",
      "authLimiter",
      "accountLookupLimiter",
      "otpLimiter",
      "registrationLimiter",
      "publicSupportLimiter",
      "adminAuthLimiter",
      "adminOtpLimiter",
    ]) {
      const idx = src.indexOf(`export const ${name} = rateLimit({`);
      expect(idx, `${name} not found`).toBeGreaterThan(-1);
      expect(
        src.slice(idx, idx + 200),
        `${name} still uses the per-process MemoryStore`,
      ).toContain("store: sharedRateLimitStore(");
    }
  });

  it("gives each limiter a distinct namespace", () => {
    const fs = require("fs") as typeof import("fs");
    const path = require("path") as typeof import("path");
    const src = fs.readFileSync(path.resolve(__dirname, "../security.ts"), "utf8");
    const prefixes = [...src.matchAll(/sharedRateLimitStore\("([^"]+)"\)/g)].map((m) => m[1]);
    expect(prefixes.length).toBe(17);
    expect(new Set(prefixes).size).toBe(17);
    expect(prefixes).toContain("locked-sign-in");
    expect(prefixes).toContain("identity-verification");
    expect(prefixes).toContain("admin-export");
    expect(prefixes).toContain("client-error");
    expect(prefixes).toContain("webhook");
  });
});

describe("admin OTP limiter is keyed on the target admin", () => {
  const fs = require("fs") as typeof import("fs");
  const path = require("path") as typeof import("path");
  const src = fs.readFileSync(path.resolve(__dirname, "../security.ts"), "utf8");
  const block = src.slice(src.indexOf("export const adminOtpLimiter"), src.indexOf("LAYER 3"));

  it("keys on the subject, so N source addresses do not buy 3N guesses", () => {
    expect(block).toContain("keyGenerator:");
    expect(block).toContain("`subject:${sessionUserId}`");
    expect(block).toContain("`subject:${claim.userId}`");
  });

  it("falls back to the IP only when no subject can be proven", () => {
    expect(block).toMatch(/return `ip:\$\{ipKeyGenerator\(/);
  });

  it("normalises the IP fallback through ipKeyGenerator, or IPv6 bypasses it entirely", () => {
    expect(block).toContain("ipKeyGenerator(");
    expect(block).not.toMatch(/return `ip:\$\{req\.ip/);
    expect(block).not.toMatch(/`ip:\$\{forwarded\}`/);
    expect(src).toMatch(/import rateLimit, \{ ipKeyGenerator \} from "express-rate-limit"/);
  });

  it("never takes the subject from an unauthenticated body field", () => {
    expect(block).not.toMatch(/body\?\.userId/);
    expect(block).toContain("verifyAdminChallengeToken(");
  });

  it("keeps the window and budget it advertises", () => {
    expect(block).toContain("windowMs: 10 * 60_000");
    expect(block).toMatch(/max:\s*3/);
    expect(block).toContain("skipSuccessfulRequests: true");
  });
});

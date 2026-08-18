/**
 * Phase 14 transport hardening: per-IP auth limiting, HSTS, and the access log.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestDatabase, createTestDatabase, seedBusiness } from "../__tests__/support/database.js";
import { TEST_PEPPER, createTestApp, drainBackground } from "../__tests__/support/http.js";
import { memoryRateLimiter } from "./middleware/rateLimit.js";
import { issueApiKey } from "../auth/apiKeys.js";

let database: TestDatabase;
let businessId: number;
let readKey: string;

beforeAll(async () => {
  database = await createTestDatabase();
  businessId = await seedBusiness(database, { legalName: "Hardening Merchant" });
  readKey = (
    await issueApiKey(database.collect, {
      businessId,
      environment: "sandbox",
      keyType: "secret",
      label: "reader",
      scopes: ["payments:read"],
      pepper: TEST_PEPPER,
    })
  ).secret;
}, 60_000);

afterAll(async () => {
  await drainBackground();
  await database?.close();
});

describe("per-IP limiting on the auth endpoints", () => {
  it("refuses further login attempts from one IP once the budget is spent", async () => {
    // A tiny budget injected so the test is deterministic and fast. The limiter is keyed
    // on the IP, which every request from the harness shares.
    const app = createTestApp(database, { authRateLimiter: memoryRateLimiter(2, 60_000) });
    const attempt = () =>
      app.send("POST", "/v1/auth/login", {
        body: { email: "nobody@example.test", password: "whatever" },
      });

    // The first two are allowed through to the handler (which answers 401 for bad creds).
    expect((await attempt()).status).toBe(401);
    expect((await attempt()).status).toBe(401);
    // The third exceeds the per-IP budget and is refused before the handler runs.
    const third = await attempt();
    expect(third.status).toBe(429);
    expect(third.headers["retry-after"]).toBeDefined();
  });

  it("does not limit an authenticated API call by IP", async () => {
    // A per-credential limiter (default 300) governs authenticated calls; the auth IP
    // limiter must not touch them, or one office NAT would throttle a whole company.
    const app = createTestApp(database, { authRateLimiter: memoryRateLimiter(1, 60_000) });
    for (let i = 0; i < 3; i += 1) {
      const response = await app.send("GET", "/v1/currencies", { apiKey: readKey });
      expect(response.status).toBe(200);
    }
  });
});

describe("HSTS", () => {
  it("is sent when HTTPS is required", async () => {
    const app = createTestApp(database, { appEnvironment: "production" });
    const response = await app.send("GET", "/v1/health");
    expect(response.headers["strict-transport-security"]).toMatch(/max-age=\d+/);
  });

  it("is absent in development, so it cannot pin HTTPS on localhost", async () => {
    const app = createTestApp(database, { appEnvironment: "development" });
    const response = await app.send("GET", "/v1/health");
    expect(response.headers["strict-transport-security"]).toBeUndefined();
  });
});

describe("the API access log", () => {
  it("writes one api_logs row per request when enabled, without a success body", async () => {
    const app = createTestApp(database, { requestLog: true });
    const response = await app.send("GET", "/v1/currencies", { apiKey: readKey });
    expect(response.status).toBe(200);
    await drainBackground();

    const rows = await database.query<{
      method: string;
      path: string;
      status: number;
      api_key_id: number | null;
      response_excerpt: unknown;
      error_code: string | null;
    }>(
      `SELECT method, path, status, api_key_id, response_excerpt, error_code
         FROM collect.api_logs WHERE path = $1 AND status = 200 ORDER BY id DESC LIMIT 1`,
      ["/v1/currencies"],
    );
    expect(rows.length).toBe(1);
    expect(rows[0]!.method).toBe("GET");
    expect(rows[0]!.api_key_id).not.toBeNull();
    // A success leaves no body excerpt and no error code — the log is not a copy of data.
    expect(rows[0]!.response_excerpt).toBeNull();
    expect(rows[0]!.error_code).toBeNull();
  });

  it("captures the error code of a failing request", async () => {
    const app = createTestApp(database, { requestLog: true });
    // No credential → 401 from the authenticate stage, which the log should still capture.
    const response = await app.send("GET", "/v1/payments");
    expect(response.status).toBe(401);
    await drainBackground();

    const rows = await database.query<{ status: number; error_code: string | null }>(
      `SELECT status, error_code FROM collect.api_logs
         WHERE path = $1 AND status = 401 ORDER BY id DESC LIMIT 1`,
      ["/v1/payments"],
    );
    expect(rows.length).toBe(1);
    expect(rows[0]!.error_code).toBe("authentication_error");
  });
});

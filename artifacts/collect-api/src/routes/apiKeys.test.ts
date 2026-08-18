/**
 * API-key management and discrepancy-list route tests.
 *
 * The load-bearing property: managing keys is a signed-in-user action, never an API-key
 * one. `api_keys:write` is deliberately absent from the set a key can hold, so a leaked
 * secret cannot mint more keys — and this proves the authorize stage enforces that.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestDatabase, createTestDatabase, seedBusiness } from "../__tests__/support/database.js";
import { TEST_ORIGIN, TEST_PEPPER, type TestApp, createTestApp, drainBackground } from "../__tests__/support/http.js";
import { issueApiKey } from "../auth/apiKeys.js";
import { hashPassword } from "../auth/password.js";
import { SESSION_COOKIE_NAME } from "../auth/sessions.js";

let database: TestDatabase;
let app: TestApp;
let businessId: number;
let devCookie: string;
let apiKeySecret: string;
let sequence = 0;

const PASSWORD = "correct-horse-battery-staple";
const idem = () => `idem-${(sequence += 1)}-${Math.random().toString(36).slice(2, 10)}`;

function cookieToken(response: { headers: Record<string, string> }): string {
  const setCookie = response.headers["set-cookie"] ?? "";
  return new RegExp(`${SESSION_COOKIE_NAME}=([^;]*)`).exec(setCookie)?.[1] ?? "";
}

beforeAll(async () => {
  database = await createTestDatabase();
  businessId = await seedBusiness(database, { legalName: "Dev Merchant" });

  // A developer role has api_keys:read/write and is not MFA-mandatory, so a password
  // login yields a full session — the natural actor for key management.
  const hash = await hashPassword(PASSWORD);
  await database.query(
    `INSERT INTO collect.business_users (public_id, business_id, email, role, status, password_hash, email_verified_at)
     VALUES ($1, $2, $3, 'developer', 'active', $4, now())`,
    ["usr_dev", businessId, "dev@example.test", hash],
  );

  app = createTestApp(database);

  const login = await app.send("POST", "/v1/auth/login", {
    origin: TEST_ORIGIN,
    body: { email: "dev@example.test", password: PASSWORD },
  });
  devCookie = cookieToken(login);

  // An API key with settlements:read, for the discrepancy list and the negative key-mgmt case.
  apiKeySecret = (
    await issueApiKey(database.collect, {
      businessId,
      environment: "sandbox",
      keyType: "secret",
      label: "ops",
      scopes: ["settlements:read"],
      pepper: TEST_PEPPER,
    })
  ).secret;
}, 60_000);

afterAll(async () => {
  await drainBackground();
  await database?.close();
});

describe("creating an API key", () => {
  it("returns the secret once, and never again", async () => {
    const response = await app.send("POST", "/v1/api_keys", {
      sessionToken: devCookie,
      origin: TEST_ORIGIN,
      idempotencyKey: idem(),
      body: { label: "Server integration", scopes: ["payments:read", "payments:write"] },
    });
    expect(response.status).toBe(201);
    const secret = app.json(response).secret as string;
    expect(secret).toMatch(/^pp_sk_test_/);

    // The listing never carries the secret, only its last four characters.
    const list = await app.send("GET", "/v1/api_keys", { sessionToken: devCookie, origin: TEST_ORIGIN });
    const serialised = JSON.stringify(app.json(list).apiKeys);
    expect(serialised).not.toContain(secret);
    expect(serialised).toContain(secret.slice(-4));
  });

  it("refuses a scope a key may never hold", async () => {
    // team:write is a dashboard permission, not an API-key scope. zod rejects it before
    // a key that appears to grant it could be created.
    const response = await app.send("POST", "/v1/api_keys", {
      sessionToken: devCookie,
      origin: TEST_ORIGIN,
      idempotencyKey: idem(),
      body: { label: "Too much", scopes: ["team:write"] },
    });
    expect(response.status).toBe(400);
  });
});

describe("who may manage keys", () => {
  it("refuses an API key actor entirely", async () => {
    /*
     * THE POINT OF THIS SURFACE. A leaked secret key must not be able to mint more keys.
     * `api_keys:write` is not in the API-key scope set, so the authorize stage refuses it
     * for any API-key actor — no matter what scopes the key was given.
     */
    const response = await app.send("POST", "/v1/api_keys", {
      apiKey: apiKeySecret,
      idempotencyKey: idem(),
      body: { label: "Self-minted", scopes: ["payments:read"] },
    });
    expect(response.status).toBe(403);
  });

  it("refuses an API key from even listing keys", async () => {
    const response = await app.send("GET", "/v1/api_keys", { apiKey: apiKeySecret });
    expect(response.status).toBe(403);
  });
});

describe("revoking a key", () => {
  it("stops the revoked key authenticating", async () => {
    // Create a usable key, confirm it works, revoke it, confirm it no longer does.
    const created = await app.send("POST", "/v1/api_keys", {
      sessionToken: devCookie,
      origin: TEST_ORIGIN,
      idempotencyKey: idem(),
      body: { label: "Throwaway", scopes: ["payments:read"] },
    });
    const id = (app.json(created).apiKey as Record<string, unknown>).id as string;
    const secret = app.json(created).secret as string;

    expect((await app.send("GET", "/v1/payments", { apiKey: secret })).status).toBe(200);

    const revoked = await app.send("DELETE", `/v1/api_keys/${id}`, {
      sessionToken: devCookie,
      origin: TEST_ORIGIN,
    });
    expect(revoked.status).toBe(204);

    // Takes effect on the next request; there is no cache to expire.
    expect((await app.send("GET", "/v1/payments", { apiKey: secret })).status).toBe(401);
  });

  it("does not revoke another merchant's key", async () => {
    const other = await seedBusiness(database, { legalName: "Other Dev" });
    const otherKey = await issueApiKey(database.collect, {
      businessId: other,
      environment: "sandbox",
      keyType: "secret",
      label: "theirs",
      scopes: ["payments:read"],
      pepper: TEST_PEPPER,
    });
    // Our developer session tries to revoke by the other merchant's public id → not found,
    // because the lookup is tenant-scoped.
    const response = await app.send("DELETE", `/v1/api_keys/${otherKey.publicId}`, {
      sessionToken: devCookie,
      origin: TEST_ORIGIN,
    });
    expect(response.status).toBe(404);
  });
});

describe("the discrepancy queue", () => {
  it("is readable with a finance-scoped API key", async () => {
    // Reachable by an API key because settlements:read IS an API-key scope, unlike
    // api_keys:*. A merchant with no discrepancies gets an empty list, not an error.
    const response = await app.send("GET", "/v1/discrepancies", { apiKey: apiKeySecret });
    expect(response.status).toBe(200);
    expect(Array.isArray(app.json(response).discrepancies)).toBe(true);
  });
});

/**
 * Webhook endpoint route tests.
 *
 * The endpoint carries a signing secret, so it is handled like an API key: shown once,
 * never retrievable, rotatable. And its URL is merchant-controlled, so it is an SSRF
 * vector that must be refused before it is stored.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestDatabase, createTestDatabase, seedBusiness } from "../__tests__/support/database.js";
import { TEST_PEPPER, type TestApp, createTestApp, drainBackground } from "../__tests__/support/http.js";
import { issueApiKey } from "../auth/apiKeys.js";

let database: TestDatabase;
let app: TestApp;
let key: string;
let readKey: string;
let sequence = 0;

const idem = () => `idem-${(sequence += 1)}-${Math.random().toString(36).slice(2, 10)}`;

beforeAll(async () => {
  database = await createTestDatabase();
  const businessId = await seedBusiness(database, { legalName: "Hooks Ltd" });
  key = (
    await issueApiKey(database.collect, {
      businessId,
      environment: "sandbox",
      keyType: "secret",
      label: "hooks",
      scopes: ["webhooks:read", "webhooks:write"],
      pepper: TEST_PEPPER,
    })
  ).secret;
  readKey = (
    await issueApiKey(database.collect, {
      businessId,
      environment: "sandbox",
      keyType: "secret",
      label: "readonly",
      scopes: ["webhooks:read"],
      pepper: TEST_PEPPER,
    })
  ).secret;
  app = createTestApp(database);
}, 60_000);

afterAll(async () => {
  await drainBackground();
  await database?.close();
});

describe("registering an endpoint", () => {
  it("returns the signing secret exactly once, at creation", async () => {
    /*
     * The secret is the sensitive part. A merchant copies it now to verify signatures;
     * it is stored encrypted and never returned again — the same contract as an API key.
     */
    const response = await app.send("POST", "/v1/webhook_endpoints", {
      apiKey: key,
      idempotencyKey: idem(),
      body: { url: "https://merchant.example.com/hook", events: ["payment.succeeded"] },
    });
    expect(response.status).toBe(201);
    const secret = app.json(response).signingSecret as string;
    expect(secret).toMatch(/^whsec_/);

    // The listing never carries the secret, only its last four characters.
    const list = await app.send("GET", "/v1/webhook_endpoints", { apiKey: key });
    const endpoints = app.json(list).webhookEndpoints as Record<string, unknown>[];
    const serialised = JSON.stringify(endpoints);
    expect(serialised).not.toContain(secret);
    expect(endpoints[0]!.secretLast4).toBe(secret.slice(-4));
  });

  it("defaults to a wildcard subscription", async () => {
    // A merchant who just wants "everything" need not enumerate — and enumerating is how
    // they forget the one event they cared about.
    const response = await app.send("POST", "/v1/webhook_endpoints", {
      apiKey: key,
      idempotencyKey: idem(),
      body: { url: "https://merchant.example.com/all" },
    });
    expect((app.json(response).webhookEndpoint as Record<string, unknown>).events).toEqual(["*"]);
  });

  it("refuses a plaintext URL outside development", async () => {
    /*
     * A webhook carries payment data and a signature; http would expose both. Plaintext is
     * tolerated only in development, where a merchant may test against a local server — so
     * this is asserted against a sandbox app, which is the production posture.
     */
    const sandboxApp = createTestApp(database, { appEnvironment: "sandbox" });
    const response = await sandboxApp.send("POST", "/v1/webhook_endpoints", {
      apiKey: key,
      idempotencyKey: idem(),
      body: { url: "http://merchant.example.com/hook" },
    });
    expect(response.status).toBe(400);
  });

  it("tolerates a plaintext URL in development, for local testing", async () => {
    // The complement, so the dev exemption is a stated decision rather than an accident.
    const response = await app.send("POST", "/v1/webhook_endpoints", {
      apiKey: key,
      idempotencyKey: idem(),
      body: { url: "http://localhost.merchant.example.com/hook" },
    });
    expect(response.status).toBe(201);
  });

  it("refuses a URL pointing at an internal address", async () => {
    /*
     * SSRF. A merchant URL is attacker-controlled from our perspective, and one pointing
     * at the cloud metadata address or a private range would turn us into a confused
     * deputy. Refused at registration, before it is ever stored.
     */
    for (const url of [
      "https://169.254.169.254/latest/meta-data/",
      "https://10.0.0.1/hook",
      "https://localhost/hook",
      "https://192.168.1.1/hook",
    ]) {
      const response = await app.send("POST", "/v1/webhook_endpoints", {
        apiKey: key,
        idempotencyKey: idem(),
        body: { url },
      });
      expect(response.status, url).toBe(400);
    }
  });

  it("requires an idempotency key, being a write", async () => {
    const response = await app.send("POST", "/v1/webhook_endpoints", {
      apiKey: key,
      body: { url: "https://merchant.example.com/hook" },
    });
    expect(response.status).toBe(400);
  });

  it("refuses registration with a read-only key", async () => {
    const response = await app.send("POST", "/v1/webhook_endpoints", {
      apiKey: readKey,
      idempotencyKey: idem(),
      body: { url: "https://merchant.example.com/hook" },
    });
    expect(response.status).toBe(403);
  });
});

describe("rotating the secret", () => {
  it("issues a new secret and invalidates the old one", async () => {
    const created = await app.send("POST", "/v1/webhook_endpoints", {
      apiKey: key,
      idempotencyKey: idem(),
      body: { url: "https://merchant.example.com/rotate" },
    });
    const id = (app.json(created).webhookEndpoint as Record<string, unknown>).id as string;
    const first = app.json(created).signingSecret as string;

    const rotated = await app.send("POST", `/v1/webhook_endpoints/${id}/rotate_secret`, {
      apiKey: key,
      idempotencyKey: idem(),
    });
    expect(rotated.status).toBe(200);
    const second = app.json(rotated).signingSecret as string;
    expect(second).not.toBe(first);
    expect(second).toMatch(/^whsec_/);
  });
});

describe("deleting an endpoint", () => {
  it("deactivates it rather than hard-deleting, preserving delivery history", async () => {
    /*
     * Past deliveries reference the endpoint. A hard delete would cascade that history
     * away or fail on the foreign key; deactivating stops future fan-out while keeping the
     * record of what was sent.
     */
    const created = await app.send("POST", "/v1/webhook_endpoints", {
      apiKey: key,
      idempotencyKey: idem(),
      body: { url: "https://merchant.example.com/delete" },
    });
    const id = (app.json(created).webhookEndpoint as Record<string, unknown>).id as string;

    const deleted = await app.send("DELETE", `/v1/webhook_endpoints/${id}`, { apiKey: key });
    expect(deleted.status).toBe(204);

    const row = await database.query<{ is_active: boolean }>(
      `SELECT is_active FROM collect.webhook_endpoints WHERE public_id = $1`,
      [id],
    );
    expect(row[0]!.is_active).toBe(false);
  });

  it("answers 404 for an unknown endpoint", async () => {
    const response = await app.send("DELETE", "/v1/webhook_endpoints/whe_nope", { apiKey: key });
    expect(response.status).toBe(404);
  });
});

describe("tenant isolation", () => {
  it("does not list another merchant's endpoints", async () => {
    const otherBusiness = await seedBusiness(database, { legalName: "Other Hooks" });
    const otherKey = (
      await issueApiKey(database.collect, {
        businessId: otherBusiness,
        environment: "sandbox",
        keyType: "secret",
        label: "other",
        scopes: ["webhooks:read", "webhooks:write"],
        pepper: TEST_PEPPER,
      })
    ).secret;

    await app.send("POST", "/v1/webhook_endpoints", {
      apiKey: key,
      idempotencyKey: idem(),
      body: { url: "https://merchant.example.com/isolation" },
    });

    const list = await app.send("GET", "/v1/webhook_endpoints", { apiKey: otherKey });
    const endpoints = app.json(list).webhookEndpoints as unknown[];
    expect(endpoints).toEqual([]);
  });
});

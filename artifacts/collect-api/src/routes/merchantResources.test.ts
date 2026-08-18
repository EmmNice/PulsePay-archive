/**
 * Customer and payment-link route tests.
 *
 * These are the merchant-facing CRUD surfaces. The interesting cases are the ones that
 * are easy to get subtly wrong: idempotent customer creation, tenant isolation on read,
 * and the public link view exposing only a payer's-eye slice.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestDatabase, createTestDatabase, seedBusiness } from "../__tests__/support/database.js";
import { TEST_PEPPER, type TestApp, createTestApp, drainBackground } from "../__tests__/support/http.js";
import { issueApiKey } from "../auth/apiKeys.js";

let database: TestDatabase;
let app: TestApp;
let key1: string;
let key2: string;
let sequence = 0;

const idem = () => `idem-${(sequence += 1)}-${Math.random().toString(36).slice(2, 10)}`;

beforeAll(async () => {
  database = await createTestDatabase();
  const businessId = await seedBusiness(database, { legalName: "Merchant One Ltd" });
  const otherId = await seedBusiness(database, { legalName: "Merchant Two Ltd" });
  key1 = (
    await issueApiKey(database.collect, {
      businessId,
      environment: "sandbox",
      keyType: "secret",
      label: "m1",
      scopes: ["customers:read", "customers:write", "payment_links:read", "payment_links:write"],
      pepper: TEST_PEPPER,
    })
  ).secret;
  key2 = (
    await issueApiKey(database.collect, {
      businessId: otherId,
      environment: "sandbox",
      keyType: "secret",
      label: "m2",
      scopes: ["customers:read", "payment_links:read"],
      pepper: TEST_PEPPER,
    })
  ).secret;
  app = createTestApp(database);
}, 60_000);

afterAll(async () => {
  await drainBackground();
  await database?.close();
});

describe("customers", () => {
  it("creates a customer", async () => {
    const response = await app.send("POST", "/v1/customers", {
      apiKey: key1,
      idempotencyKey: idem(),
      body: { email: "buyer@example.test", name: "A Buyer" },
    });
    expect(response.status).toBe(201);
    expect((app.json(response).customer as Record<string, unknown>).email).toBe("buyer@example.test");
  });

  it("returns the existing customer for a repeated email rather than a conflict", async () => {
    /*
     * A merchant re-sending a known payer is normal, not an error. A 409 here would push
     * them towards inventing distinct emails, which corrupts their own customer list.
     */
    const first = await app.send("POST", "/v1/customers", {
      apiKey: key1,
      idempotencyKey: idem(),
      body: { email: "repeat@example.test", name: "First" },
    });
    const second = await app.send("POST", "/v1/customers", {
      apiKey: key1,
      idempotencyKey: idem(),
      body: { email: "repeat@example.test", name: "Second" },
    });
    expect(second.status).toBe(201);
    // Same customer id, so no duplicate row was created.
    const firstId = (app.json(first).customer as Record<string, unknown>).id;
    const secondId = (app.json(second).customer as Record<string, unknown>).id;
    expect(secondId).toBe(firstId);
  });

  it("lowercases the email so case does not create duplicates", async () => {
    const a = await app.send("POST", "/v1/customers", {
      apiKey: key1,
      idempotencyKey: idem(),
      body: { email: "MixedCase@example.test" },
    });
    const b = await app.send("POST", "/v1/customers", {
      apiKey: key1,
      idempotencyKey: idem(),
      body: { email: "mixedcase@example.test" },
    });
    expect((app.json(a).customer as Record<string, unknown>).id).toBe(
      (app.json(b).customer as Record<string, unknown>).id,
    );
  });

  it("requires an idempotency key, because it is a write", async () => {
    // The blanket guard: every :write route carries one. Harmless here, and it keeps the
    // rule simple enough that the money-moving routes cannot slip through it.
    const response = await app.send("POST", "/v1/customers", {
      apiKey: key1,
      body: { email: "nokey@example.test" },
    });
    expect(response.status).toBe(400);
  });

  it("does not read another merchant's customer", async () => {
    const created = await app.send("POST", "/v1/customers", {
      apiKey: key1,
      idempotencyKey: idem(),
      body: { email: "private@example.test" },
    });
    const id = (app.json(created).customer as Record<string, unknown>).id as string;
    const response = await app.send("GET", `/v1/customers/${id}`, { apiKey: key2 });
    // 404, not 403 — row-level security returns nothing, so we cannot tell "not yours"
    // from "not there".
    expect(response.status).toBe(404);
  });

  it("refuses a customer write with a read-only key", async () => {
    const response = await app.send("POST", "/v1/customers", {
      apiKey: key2,
      idempotencyKey: idem(),
      body: { email: "denied@example.test" },
    });
    expect(response.status).toBe(403);
  });
});

describe("payment links", () => {
  it("creates a fixed-amount link", async () => {
    const response = await app.send("POST", "/v1/payment_links", {
      apiKey: key1,
      idempotencyKey: idem(),
      body: { title: "Donate ₦2,000", amount: 200_000, currency: "NGN", slug: `donate-${sequence}` },
    });
    expect(response.status).toBe(201);
    const link = app.json(response).paymentLink as Record<string, unknown>;
    expect(link.amount).toBe(200_000);
    expect(link.slug).toBe(`donate-${sequence}`);
  });

  it("allows an open-amount link where the payer chooses", async () => {
    // A null amount is a deliberate absence — the payer decides — not a zero, which would
    // be a free payment.
    const response = await app.send("POST", "/v1/payment_links", {
      apiKey: key1,
      idempotencyKey: idem(),
      body: { title: "Pay what you can", currency: "NGN" },
    });
    expect(response.status).toBe(201);
    expect((app.json(response).paymentLink as Record<string, unknown>).amount).toBeNull();
  });

  it("generates a slug when none is given, so a link is always shareable", async () => {
    const response = await app.send("POST", "/v1/payment_links", {
      apiKey: key1,
      idempotencyKey: idem(),
      body: { title: "No slug", currency: "NGN" },
    });
    expect((app.json(response).paymentLink as Record<string, unknown>).slug).toBeTruthy();
  });

  it("rejects a slug that would break a URL", async () => {
    const response = await app.send("POST", "/v1/payment_links", {
      apiKey: key1,
      idempotencyKey: idem(),
      body: { title: "Bad slug", currency: "NGN", slug: "has spaces/and-slash" },
    });
    expect(response.status).toBe(400);
  });

  it("exposes only a payer's slice through the public resolve", async () => {
    /*
     * The public view carries the link's terms and the merchant's name, and nothing about
     * the merchant's internal state or how many times the link has been used — commercial
     * information a payer has no need for.
     */
    const created = await app.send("POST", "/v1/payment_links", {
      apiKey: key1,
      idempotencyKey: idem(),
      body: { title: "Public terms", amount: 150_000, currency: "NGN", maxUses: 3 },
    });
    const id = (app.json(created).paymentLink as Record<string, unknown>).id as string;

    const resolved = await app.send("GET", `/v1/links/${id}`);
    expect(resolved.status).toBe(200);
    const link = app.json(resolved).link as Record<string, unknown>;
    expect(link.title).toBe("Public terms");
    expect(link.amount).toBe(150_000);
    expect(link.merchantName).toBe("Merchant One Ltd");
    expect(link.active).toBe(true);
    // Internal and commercial fields are absent.
    const serialised = JSON.stringify(resolved.body);
    expect(serialised).not.toMatch(/useCount|maxUses|businessId|isActive/);
  });

  it("resolves without a credential", async () => {
    const created = await app.send("POST", "/v1/payment_links", {
      apiKey: key1,
      idempotencyKey: idem(),
      body: { title: "Open link", amount: 100_000, currency: "NGN" },
    });
    const id = (app.json(created).paymentLink as Record<string, unknown>).id as string;
    const resolved = await app.send("GET", `/v1/links/${id}`);
    expect(resolved.status).toBe(200);
  });

  it("reports a link closed once it has expired", async () => {
    const created = await app.send("POST", "/v1/payment_links", {
      apiKey: key1,
      idempotencyKey: idem(),
      body: { title: "Expiring", amount: 100_000, currency: "NGN", expiresInSeconds: 60 },
    });
    const id = (app.json(created).paymentLink as Record<string, unknown>).id as string;

    // Move its expiry into the past directly (no state machine governs a link).
    await database.query(
      `UPDATE collect.payment_links SET expires_at = now() - interval '1 hour' WHERE public_id = $1`,
      [id],
    );

    const resolved = await app.send("GET", `/v1/links/${id}`);
    // A closed link says so rather than 404, so a checkout page can explain it.
    expect(app.json(resolved).link).toMatchObject({ active: false });
  });

  it("does not list another merchant's links", async () => {
    await app.send("POST", "/v1/payment_links", {
      apiKey: key1,
      idempotencyKey: idem(),
      body: { title: "Private", amount: 100_000, currency: "NGN" },
    });
    const response = await app.send("GET", "/v1/payment_links", { apiKey: key2 });
    const links = (app.json(response).paymentLinks ?? []) as unknown[];
    expect(links).toEqual([]);
  });
});

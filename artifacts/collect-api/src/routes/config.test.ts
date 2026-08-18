/**
 * The GET /v1/currencies configuration read.
 *
 * The dashboard must learn currency availability from the backend, not a hard-coded list.
 * This proves the endpoint is authenticated, returns every represented currency with its
 * enablement flag, and reports NGN enabled with USD/EUR/GBP disabled.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestDatabase, createTestDatabase, seedBusiness } from "../__tests__/support/database.js";
import { TEST_PEPPER, type TestApp, createTestApp, drainBackground } from "../__tests__/support/http.js";
import { issueApiKey } from "../auth/apiKeys.js";

let database: TestDatabase;
let app: TestApp;
let readKey: string;

beforeAll(async () => {
  database = await createTestDatabase();
  const businessId = await seedBusiness(database, { legalName: "Currency Merchant" });
  app = createTestApp(database);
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

interface CurrencyRow {
  currency: string;
  enabled: boolean;
  symbol: string;
}

describe("listing currencies", () => {
  it("requires authentication", async () => {
    const response = await app.send("GET", "/v1/currencies");
    expect(response.status).toBe(401);
  });

  it("returns every represented currency with its enablement, read with payments:read", async () => {
    const response = await app.send("GET", "/v1/currencies", { apiKey: readKey });
    expect(response.status).toBe(200);
    const currencies = app.json(response).currencies as CurrencyRow[];
    const byCode = new Map(currencies.map((c) => [c.currency, c]));

    expect(byCode.get("NGN")?.enabled).toBe(true);
    expect(byCode.get("USD")?.enabled).toBe(false);
    expect(byCode.get("EUR")?.enabled).toBe(false);
    expect(byCode.get("GBP")?.enabled).toBe(false);
    // Display metadata comes through so the frontend need not hard-code symbols either.
    expect(byCode.get("NGN")?.symbol).toBe("₦");
  });
});

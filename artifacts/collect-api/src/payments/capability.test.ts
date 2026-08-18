/**
 * Currency and provider-capability resolution.
 *
 * The load-bearing properties:
 *   · A disabled currency is refused regardless of environment.
 *   · An UNCONFIRMED capability (no `provider_capabilities` row) is refused in PRODUCTION
 *     but permitted in SANDBOX — so `provider_capabilities` stays empty until a real
 *     confirmation exists, production never moves money on an assumption, and the sandbox
 *     integration path keeps working.
 *   · A present row is authoritative: enabled ⇒ allowed, disabled ⇒ refused.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestDatabase, createTestDatabase } from "../__tests__/support/database.js";
import { providerDouble } from "../__tests__/support/http.js";
import {
  assertCurrencyEnabled,
  listCurrencyConfig,
  resolveCollectionCapability,
} from "./capability.js";

let database: TestDatabase;
const deps = () => ({ db: database.collect, provider: providerDouble() });

async function clearCapabilities(): Promise<void> {
  await database.query("DELETE FROM collect.provider_capabilities");
}

async function addCapability(
  environment: "sandbox" | "production",
  currency: string,
  method: string,
  enabled: boolean,
): Promise<void> {
  await database.query(
    `INSERT INTO collect.provider_capabilities
       (provider, environment, currency, payment_method_code, enabled)
     VALUES ('flutterwave', $1::collect.environment, $2, $3, $4)`,
    [environment, currency, method, enabled],
  );
}

beforeAll(async () => {
  database = await createTestDatabase();
}, 60_000);

afterAll(async () => {
  await database?.close();
});

describe("currency enablement", () => {
  it("reports NGN enabled and USD/EUR/GBP represented but disabled", async () => {
    const config = await listCurrencyConfig(deps());
    const byCode = new Map(config.map((c) => [c.currency, c]));
    expect(byCode.get("NGN")?.enabled).toBe(true);
    expect(byCode.get("USD")?.enabled).toBe(false);
    expect(byCode.get("EUR")?.enabled).toBe(false);
    expect(byCode.get("GBP")?.enabled).toBe(false);
    // The disabled ones are RETURNED, not hidden — the represented-but-disabled state
    // must be visible to a frontend.
    expect(config).toHaveLength(4);
  });

  it("passes for an enabled currency and throws for a disabled one", async () => {
    await expect(assertCurrencyEnabled(deps(), "NGN")).resolves.toBeUndefined();
    await expect(assertCurrencyEnabled(deps(), "USD")).rejects.toThrow(/not enabled/i);
  });
});

describe("collection capability, with no confirmed capabilities", () => {
  beforeAll(clearCapabilities);

  it("refuses a disabled currency in every environment", async () => {
    for (const environment of ["sandbox", "production"] as const) {
      const decision = await resolveCollectionCapability(deps(), {
        currency: "USD",
        method: "bank_transfer",
        environment,
      });
      expect(decision.allowed).toBe(false);
      if (!decision.allowed) expect(decision.code).toBe("currency_disabled");
    }
  });

  it("permits an enabled currency in sandbox, marking it unconfirmed", async () => {
    // Sandbox is permissive so integration can proceed; the adapter's own capability
    // still gates the real provider call. `provider_capabilities` stays empty.
    const decision = await resolveCollectionCapability(deps(), {
      currency: "NGN",
      method: "bank_transfer",
      environment: "sandbox",
    });
    expect(decision).toEqual({ allowed: true, confirmed: false });
  });

  it("refuses an enabled currency in production until the capability is confirmed", async () => {
    // The honest posture: no real money moves on an unconfirmed provider capability.
    const decision = await resolveCollectionCapability(deps(), {
      currency: "NGN",
      method: "bank_transfer",
      environment: "production",
    });
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) expect(decision.code).toBe("capability_unconfirmed");
  });
});

describe("collection capability, with a confirmed row", () => {
  it("allows production once a capability row is enabled — no engine change", async () => {
    await clearCapabilities();
    await addCapability("production", "NGN", "bank_transfer", true);
    const decision = await resolveCollectionCapability(deps(), {
      currency: "NGN",
      method: "bank_transfer",
      environment: "production",
    });
    expect(decision).toEqual({ allowed: true, confirmed: true });
  });

  it("refuses when the row exists but is explicitly disabled", async () => {
    await clearCapabilities();
    await addCapability("production", "NGN", "bank_transfer", false);
    const decision = await resolveCollectionCapability(deps(), {
      currency: "NGN",
      method: "bank_transfer",
      environment: "production",
    });
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) expect(decision.code).toBe("capability_disabled");
    await clearCapabilities();
  });
});

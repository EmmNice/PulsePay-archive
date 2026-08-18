import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AUDIT_ACTIONS, REDACTED, recordAudit, redactSecrets } from "./log.js";
import { type TestDatabase, createTestDatabase, seedBusiness } from "../__tests__/support/database.js";

let database: TestDatabase;
let business: number;

beforeAll(async () => {
  database = await createTestDatabase();
  business = await seedBusiness(database);
}, 60_000);

afterAll(async () => {
  await database?.close();
});

describe("redaction", () => {
  it("removes obvious credential fields", () => {
    expect(
      redactSecrets({ password: "hunter2", apiKey: "pp_sk_live_x", token: "t", ok: "kept" }),
    ).toEqual({ password: REDACTED, apiKey: REDACTED, token: REDACTED, ok: "kept" });
  });

  it("removes nested credentials, which is how they actually arrive", () => {
    // The realistic mistake is passing a whole request body or database row,
    // where the secret is two levels down.
    expect(
      redactSecrets({
        request: { body: { email: "a@b.test", password: "hunter2" } },
        key: { secretHash: "abc", last4: "1234" },
      }),
    ).toEqual({
      request: { body: { email: "a@b.test", password: REDACTED } },
      key: { secretHash: REDACTED, last4: "1234" },
    });
  });

  it("removes national identifiers", () => {
    // BVN and NIN are encrypted at rest and never returned by any API; they must
    // not reappear in a table that is deliberately never deleted.
    expect(redactSecrets({ bvn: "12345678901", nin: "9876", bvnLast4: "8901" })).toEqual({
      bvn: REDACTED,
      nin: REDACTED,
      bvnLast4: REDACTED,
    });
  });

  it("removes card data", () => {
    expect(redactSecrets({ cardNumber: "4111111111111111", cvv: "123", pan: "x" })).toEqual({
      cardNumber: REDACTED,
      cvv: REDACTED,
      pan: REDACTED,
    });
  });

  it("removes headers that carry credentials", () => {
    expect(redactSecrets({ authorization: "Bearer x", cookie: "s=1", accept: "json" })).toEqual({
      authorization: REDACTED,
      cookie: REDACTED,
      accept: "json",
    });
  });

  it("matches regardless of casing or separator style", () => {
    expect(
      redactSecrets({ API_KEY: "x", "api-key": "y", ApiKey: "z", secret_hash: "w" }),
    ).toEqual({ API_KEY: REDACTED, "api-key": REDACTED, ApiKey: REDACTED, secret_hash: REDACTED });
  });

  it("redacts buffers outright, since ciphertext has no place here", () => {
    expect(redactSecrets({ blob: Buffer.from("ciphertext") })).toEqual({ blob: REDACTED });
  });

  it("walks arrays", () => {
    expect(redactSecrets([{ password: "a" }, { ok: "b" }])).toEqual([
      { password: REDACTED },
      { ok: "b" },
    ]);
  });

  it("keeps ordinary values, including falsy ones", () => {
    expect(
      redactSecrets({ amount: 0, live: false, note: "", nothing: null, when: new Date(0) }),
    ).toEqual({
      amount: 0,
      live: false,
      note: "",
      nothing: null,
      when: "1970-01-01T00:00:00.000Z",
    });
  });

  it("bounds recursion, so a pathological object cannot hang the audit path", () => {
    // An audit write must never be the thing that fails a request.
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => redactSecrets(cyclic)).not.toThrow();
  });
});

describe("the action catalogue", () => {
  it("covers everything prompt §26 lists as auditable", () => {
    const required = [
      "api_key.created",
      "api_key.revoked",
      "webhook.endpoint_created",
      "bank_details.changed",
      "payment.created",
      "refund.requested",
      "payout.requested",
      "settlement.reconciled",
      "auth.login_succeeded",
      "auth.login_failed",
      "business.suspended",
      "business.live_enabled",
    ];
    for (const action of required) {
      expect(AUDIT_ACTIONS, action).toContain(action);
    }
  });

  it("has no duplicates", () => {
    expect(new Set(AUDIT_ACTIONS).size).toBe(AUDIT_ACTIONS.length);
  });
});

describe("writing rows", () => {
  it("records actor, action, target and context", async () => {
    await recordAudit(database.collect, {
      businessId: business,
      environment: "sandbox",
      actorType: "business_user",
      actorId: "42",
      actorLabel: "ada@example.test",
      action: "api_key.created",
      targetType: "api_key",
      targetId: "key_abc",
      after: { label: "production key", scopes: ["payments:read"] },
      ip: "203.0.113.7",
      userAgent: "vitest",
      requestId: "req_1",
    });

    const rows = await database.query<{
      action: string;
      actor_label: string;
      target_id: string;
      after: unknown;
      ip: string;
    }>(
      // host() rather than ::text: casting an inet to text includes the prefix
      // length, so a plain address comes back as "203.0.113.7/32".
      `SELECT action, actor_label, target_id, after, host(ip) AS ip
         FROM collect.audit_logs WHERE business_id = $1 AND action = 'api_key.created'`,
      [business],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.actor_label).toBe("ada@example.test");
    expect(rows[0]!.target_id).toBe("key_abc");
    expect(rows[0]!.ip).toBe("203.0.113.7");
    expect(rows[0]!.after).toEqual({ label: "production key", scopes: ["payments:read"] });
  });

  it("redacts a secret a caller passed by mistake", async () => {
    // The safety net working. A caller should not do this; sooner or later one does.
    await recordAudit(database.collect, {
      businessId: business,
      actorType: "system",
      action: "api_key.created",
      after: { secret: "pp_sk_live_REALSECRET", last4: "1234" },
    });
    const rows = await database.query<{ after: { secret: string; last4: string } }>(
      `SELECT after FROM collect.audit_logs
        WHERE business_id = $1 AND after ? 'secret' ORDER BY id DESC LIMIT 1`,
      [business],
    );
    expect(rows[0]!.after.secret).toBe(REDACTED);
    expect(rows[0]!.after.last4).toBe("1234");
  });

  it("accepts an entry with no business, for platform and pre-auth events", async () => {
    // A failed login has no tenant context yet; a platform administrator
    // suspending a business acts across tenants.
    await recordAudit(database.collect, {
      actorType: "platform_staff",
      actorId: "staff-1",
      action: "business.suspended",
      targetType: "business",
      targetId: "bus_x",
    });
    const rows = await database.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM collect.audit_logs
        WHERE business_id IS NULL AND action = 'business.suspended'`,
    );
    expect(rows[0]!.count).toBe(1);
  });

  it("never throws, so logging cannot fail the action it records", async () => {
    // A payment that succeeded and went unlogged is a reporting problem. A payment
    // refused because logging failed is a customer-facing outage.
    await expect(
      recordAudit(database.collect, {
        businessId: 999_999_999,
        actorType: "system",
        action: "payment.created",
      }),
    ).resolves.toBeUndefined();
  });

  it("writes environment-agnostic rows with a null environment", async () => {
    await recordAudit(database.collect, {
      businessId: business,
      actorType: "business_user",
      action: "auth.password_changed",
    });
    const rows = await database.query<{ environment: string | null }>(
      `SELECT environment FROM collect.audit_logs
        WHERE business_id = $1 AND action = 'auth.password_changed'`,
      [business],
    );
    expect(rows[0]!.environment).toBeNull();
  });
});

describe("visibility to the merchant", () => {
  it("lets a merchant read its own audit trail, including environment-agnostic rows", async () => {
    // audit_logs.environment is nullable because some actions are not
    // environment-specific. The tenant policy therefore admits NULL rather than
    // requiring equality, or those rows would be invisible to the merchant they
    // concern — silently hiding audit history.
    await recordAudit(database.collect, {
      businessId: business,
      actorType: "business_user",
      action: "auth.logout",
    });
    const rows = await database.asTenant(business, (tx) =>
      tx.query<{ action: string }>(
        `SELECT action FROM collect.audit_logs WHERE action = 'auth.logout'`,
      ),
    );
    expect(rows.length).toBeGreaterThan(0);
  });

  it("does not expose another merchant's trail", async () => {
    const other = await seedBusiness(database);
    const rows = await database.asTenant(other, (tx) =>
      tx.query(`SELECT action FROM collect.audit_logs`),
    );
    expect(rows).toEqual([]);
  });
});
